# Plan: Detect services and commit the workspace repo

**Status:** Approved
**Feature:** F1 Detect services and commit the workspace repo (#486)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@f0bb62e
**Architecture:** .maestro/docs/features/multi-service-projects/F1-detect-services-and-commit-the/architecture.md@b7b29b2
**UX:** .maestro/docs/features/multi-service-projects/F1-detect-services-and-commit-the/ux.md@7629785 (mockups/01–10)
**QA plan:** .maestro/docs/features/multi-service-projects/F1-detect-services-and-commit-the/qa-plan.md@a9ecc57

## Global constraints

- Node `>=24.16`, ESM (`"type": "module"`). Erasable TypeScript only: no `enum`, no `namespace`, no parameter properties. Relative imports end in `.ts`. Runtime dependencies stay `yaml`, `zod`, `@modelcontextprotocol/server`; dev dependencies stay `typescript`, `@types/node`. No native modules, no new dependency.
- No `process.env` read anywhere in `src/multirepo/`, `src/cli/`, `src/mcp/`. Every function that shells out to git (`clone()`, `commit()`) takes `env: Record<string, string>` as an explicit argument, passed down from the CLI/MCP caller the same way existing commands already receive it. `detect()` and its helpers take no `env` at all (architecture: "detect() makes no git calls").
- Work test first. Task 1 writes every automated scenario (S1–S19) as a failing test before any production code exists, and also updates the two existing MCP tool-list snapshot tests to expect the four new tool names (also red until Task 7). Later tasks make these pass and must not weaken or delete an assertion Task 1 wrote. Tests fail for the right reason (`Cannot find module`/missing export/snapshot mismatch), not a syntax error — Task 1 must run and read the failure before finishing. S15 (the static no-import check) is the one exception: it is true from the start, before any `src/multirepo/` file exists, and must stay green throughout — Task 1's own red-bar expectations must say so explicitly, not lump it in with the rest.
- Do not edit `architecture.md`, `ux.md`, `qa-plan.md`, or the PRD. The PRD's F1 Issue cell stays empty; recording #486 there is outside this slice. Do not edit `src/config/load.ts`, any store-path call site, or `src/tracker/select.ts` — S15/S16 are regression locks proving `src/multirepo/` stays unreferenced from those paths.
- Reuse, do not reinvent: `git`/`gitAsync` from `src/worktree/worktree.ts` for every git call; the walk-up-to-`.git` pattern from `src/configure/surface.ts`'s `inMainCheckout` (not the function itself) for a new `isGitCheckout(path)` helper, which must accept both a `.git` directory and a `.git` file (worktree); `src/config/schema.ts`'s plain `z.object` style for `WorkspaceConfigSchema`; the existing `yaml` dependency for reading/writing `workspace.yml`; `test/helpers/workspace-fixture.ts`'s `makeWorkspaceFixture` as the only fixture — no second fixture is added. That fixture exports its own `DependencyEdge` type (file-based, for describing what it planted); production code and its tests import `DependencyEdge` from `src/multirepo/types.ts` instead — the two types are related but distinct, do not conflate them in an import.
- Module tree is `src/multirepo/` (not `src/workspace/` — architecture's "Module placement" decision: `workspace` already names an unrelated concept elsewhere in this codebase). The on-disk file is still named `.maestro/workspace.yml`.
- `WorkspacePlan.services` entries are `{ path, include }` only — no `configured` field. `configured` is never user-confirmed data; `commit()` always re-reads it from disk (`existsSync(<service>/.maestro/config.yml)`) at commit time, independently of whatever the plan says, and only writes a link file when both `include` is true and that fresh disk read says `configured`.
- `ensureGitignored`'s match is an exact trimmed-line comparison, not architecture.md's looser "substring check" wording — this plan's stricter rule governs, so `services/x` never false-matches an existing `services/` line.
- `DetectResult.docsHome` is always an absolute path. The `docs_home` field `commit()` writes into `workspace.yml` is relative (e.g. `docs/`) when the confirmed path is inside the workspace main checkout, and absolute otherwise.
- Run tests with `npm run test:file -- <files>` (never bare `node --test`). Tests never call a real model CLI, GitHub, cmux, or herdr; they only ever touch disposable fixture directories. Every git-backed test passes its own `env` object shaped like `test/worktree/worktree.test.ts`'s `repo()` helper: `{ PATH: process.env.PATH ?? "", HOME: <a throwaway dir>, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }` — never the test runner's own inherited `process.env` wholesale. Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`. After the last wave, the full suite `npm run test:quiet` must pass once; the controller runs that under a CPU lease (`lease_acquire`) before the PR, and dispatches `qa` on the cheapest cloud tier to run it once more.
- `Tier: pool` means omit a tier override so configured routing balances runtimes. Tasks sharing a wave are independent and have disjoint `Files` lists; a task may touch several files only when it owns all of them for this slice. The controller reviews each diff with `git diff` and the `reviewer` role before commit. Every commit message this plan's tasks produce ends with these two lines, copied verbatim:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01CuiQunqbJXqjL5HdF6hhF4
  ```

- S20–S24 are manual sign-off scenarios, not covered by any task here; they run against the `.maestro/runs/signoff-486` copy that Task 2's seed script produces, per `qa-plan.md`'s existing setup command. No task edits `qa-plan.md`; if its inline `node -e '...'` setup command should instead invoke the committed script, that is a follow-up note for whoever runs sign-off, not part of this plan.

## Waves

Wave 1 is Task 1 alone: it writes every automated-scenario test (S1–S19) plus two snapshot updates, all currently failing or red because `src/multirepo/` and the new CLI/MCP surface do not exist yet. Wave 2 is Task 2 alone (foundational types, schema, gitignore helper, link-file helpers, and the sign-off seed script) because every later production task imports from it. Wave 3 is Task 3, Task 4, and Task 5 in parallel: `detect.ts`, `clone.ts`, and `commit.ts` are independent of each other (none calls into another's module) and all depend only on Task 2. Wave 4 is Task 6 and Task 7 in parallel: the CLI and MCP shells touch disjoint files (`src/cli/main.ts` + `src/cli/args.ts` vs. `src/mcp/tools.ts`) and both only call the already-finished core functions from wave 3. Wave 5 is Task 8 and Task 9 in parallel: the plugin skill and the setup docs are disjoint files, both describing the now-complete CLI/MCP surface.

### Task 1. Write every automated-scenario test (S1–S19) and the two MCP tool-list snapshots

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/multirepo/detect.test.ts, test/multirepo/clone.test.ts, test/multirepo/commit.test.ts, test/multirepo/link.test.ts, test/multirepo/invariance.test.ts, test/cli/workspace.test.ts, test/mcp/workspace.test.ts, test/mcp/server.test.ts, test/cli/mcp.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19

Do not add any production file under `src/multirepo/`, `src/cli/`, or `src/mcp/`. Import only from `test/helpers/workspace-fixture.ts` (`makeWorkspaceFixture`) and the not-yet-existing `src/multirepo/*` modules named in architecture.md's Interfaces section — the import itself is what makes most of these tests fail first (module not found), which is the expected red. `test/multirepo/invariance.test.ts`'s S15 is the exception: it must statically read source text only (no import of `src/multirepo/`) and pass from the moment this task is written, since the directory simply does not exist yet to be imported by anything; keep S16 as a `dynamic import()` of `commit()` inside its own test body, not a top-level import, so the file as a whole can still load and run S15 even before `commit.ts` exists (S16 itself stays red until Task 5 lands).

Write these tests exactly against the signatures in architecture.md's Interfaces section (`DetectedService`, `DependencyEdge`, `DetectResult`, `WorkspacePlan`, `CommitResult`, `detectServices`, `inferEdges`, `order`, `detect`, `clone`, `validateDocsHome`, `commit`, `readWorkspaceLink`, `writeWorkspaceLink`, `removeWorkspaceLink`, `ensureGitignored`, `WorkspaceConfigSchema`), with the `WorkspacePlan.services` shape narrowed per Global constraints (`{ path, include }`, no `configured`):

- **`test/multirepo/detect.test.ts`** — S1 (`detectServices` lists api/web/shared/worker with correct `path`/`configured`; also add a fifth entry before asserting — a linked worktree under `services/` whose `.git` is a *file*, not a directory, created with `git worktree add` against one of the fixture's service repos or a fresh throwaway repo — and assert it is listed too, proving the `.git`-file case counts; `detect()`'s `skipped` field separately lists `services/notes`), S2 (`inferEdges` returns the fixture's three edges — `web→shared` and `worker→shared` package edges, `web→api` openapi edge — each with a `reason` string that names the producing file and field, e.g. contains `package.json` and the dependency/openapi key; also assert the openapi edge's resolved path — `web/../api/openapi.yaml` — actually resolves inside the `api` service's own directory, not merely that the field was present), S3 (`order()` over the fixture's edges returns a valid topological order — services before their dependents — with ties broken alphabetically by path; do not assert the exact fixture `order` array verbatim since architecture states any valid topological order is acceptable, assert validity + the specific alphabetical tie-break instead), S4 (plant a two-service mutual dependency by writing a temporary second `package.json` pair under two fixture services or a fresh minimal pair of repos — reuse `makeWorkspaceFixture`'s `git` helper — and assert `order()` returns a non-empty `cycle` containing both, both appended alphabetically at the tail of `order`, and does not throw), S5 (`detect(workspace)` returns a full `DetectResult` matching the fixture's known shape, `docsHome` absolute, and prove no write happened by checking `.maestro/workspace.yml` still does not exist afterward), S13 (write a `.maestro/workspace.yml` by hand first — any shape `WorkspaceConfigSchema` accepts — then call `detect()` again and assert `diff.added`/`diff.removed`/`diff.unchanged` partition correctly, and that the previously-confirmed order for unchanged services and the prior `docsHome`/`stackIdleTimeout`/`controllerCap` are carried over into the top-level `DetectResult` fields, not nested under `diff`).
- **`test/multirepo/clone.test.ts`** — S8 (`clone(fixture.workspace, fixture.cloneUrl, undefined, env)` clones into `services/billing` and resolves with that path; calling it again, or pointing at any already-occupied `services/<name>`, rejects before invoking git, naming the conflicting path in the thrown error's message), S9 (first remove the `services/` line from the fixture workspace's `.gitignore` — or write an empty file — then `clone()`, then assert `git check-ignore services/billing` (via the fixture's own `git` helper) succeeds; clone a second service and assert the `.gitignore` still has exactly one `services/` line, not two).
- **`test/multirepo/commit.test.ts`** — S6 (`validateDocsHome` accepts the fixture workspace's `docs/` subpath and any other git-checkout path such as `fixture.services.api`, and rejects a plain non-git temp directory with a `{ ok: false, reason }` shape, never throwing), S7 (call `commit()` directly — bypassing any pre-check — with a plan whose `docsHome` is a non-git directory, and assert it throws before `.maestro/workspace.yml` is written), S10 (`commit()` with a full confirmed plan over `api`/`web` writes `.maestro/workspace.yml` validated against `WorkspaceConfigSchema` with `services` in confirmed order, `docs_home` written relative to the workspace checkout when the chosen path is inside it (the default `docs/` case) and absolute otherwise (assert both cases), `stack_idle_timeout` when given, `controller_cap` defaulting to 5; `CommitResult.commitSha` matches `git rev-parse HEAD` read independently via the fixture's `git` helper), S12 (a plan entry `{ path: "services/shared", include: false }` produces no `.maestro/workspace.link` under `services/shared` and appears in `CommitResult.excluded` with `reason: "declined"`), S19 (call `commit()` twice with the same plan; assert the second call's `CommitResult` is equivalent, `workspace.yml` content is identical, no duplicate `.gitignore` line, and link files are unchanged — also simulate a partial first run by calling `commit()` then manually deleting one service's link file before the second call, asserting the second call restores it without re-committing `workspace.yml` needlessly, i.e. the commit sha from a no-op workspace.yml write is unchanged).
- **`test/multirepo/link.test.ts`** — S11 (after `commit()` on a plan including `{ path: "services/api", include: true }`, assert `services/api/.maestro/workspace.link` contains exactly one line, the fixture workspace's absolute path, and `git check-ignore` confirms it is ignored in `api`'s own `.gitignore`, and that `api`'s repo has no new commit — compare `git rev-parse HEAD` before/after), S14 (two sub-cases, both against a *configured* service so `detect()` is never involved: (a) commit a plan including `{ path: "services/api", include: true }`, confirm its link file exists, keep `api` on disk exactly as-is, then commit a second plan with `{ path: "services/api", include: false }` and assert `removeWorkspaceLink`'s effect — the stale `.maestro/workspace.link` under `services/api` is gone — and that `CommitResult.excluded` reports it with `reason: "declined"`; (b) commit a plan including `{ path: "services/web", include: true }`, confirm its link file exists, then commit a second plan whose `services` array omits `services/web` entirely (simulating it having dropped out of a prior re-detect's membership, independent of whether `web` still exists on disk) and assert its stale link file is removed and `CommitResult.excluded` reports it with `reason: "removed"` — this is the one case that exercises the "removed" reason, distinct from S12's and (a)'s "declined").
- **`test/multirepo/invariance.test.ts`** — S15 (read the source text of `src/config/load.ts`, every file under `src/store/`, and `src/tracker/select.ts` with `readFileSync`, and assert none contains `multirepo` as a relative-import target — a plain substring/regex check on `from "../multirepo` or `from "./multirepo`-style paths resolved to that directory, not a module-graph walk; no import of `src/multirepo/` anywhere in this test — must pass immediately, before any later task runs), S16 (dynamically `import()` `loadConfig`, the store-path join, and `trackerFor`, run them against the fixture's `api` checkout, capture the result, then dynamically `import()` `commit()` so `api` gets a link file, then re-run the same three and assert byte-for-byte/deep-equal identical results).
- **`test/cli/workspace.test.ts`** — S17 (spawn or call the CLI entry the way other `test/cli/*.test.ts` files already do for `maestro <command>`; `maestro workspace detect` against the fixture workspace prints a plain report containing each service, its configured/unconfigured state, the skipped non-git child, the proposed order, `cycle: (none)` when empty, and the docs home; `maestro workspace detect --json` prints JSON that parses and, field by field, matches `DetectResult`'s shape — `services`, `skipped`, `edges`, `order`, `cycle`, `docsHome`, `controllerCap`, and `stackIdleTimeout`/`diff` only when applicable — not a comparison against mockups/10's literal text, which is illustrative prose, not a wire-format contract).
- **`test/mcp/workspace.test.ts`** — S18 (following the `Client` class pattern in `test/mcp/feature.test.ts:22-27`, assert `workspace_detect`, `workspace_clone`, `workspace_validate_docs_home`, and `workspace_commit` are registered and each returns the same shape as its CLI/core counterpart against the fixture).
- **`test/mcp/server.test.ts`** — update the existing `"tools/list returns the controller tools"` sorted-name assertion (around line 102) to insert `"workspace_clone", "workspace_commit", "workspace_detect", "workspace_validate_docs_home"` at their correct alphabetical positions in the existing `.sort()`-ed array. This makes that test red until Task 7 registers them.
- **`test/cli/mcp.test.ts`** — same insertion into the sorted tool-name array the `tools/list` round-trip test asserts (around line 105).

Run `npm run test:file -- test/multirepo/detect.test.ts test/multirepo/clone.test.ts test/multirepo/commit.test.ts test/multirepo/link.test.ts test/multirepo/invariance.test.ts test/cli/workspace.test.ts test/mcp/workspace.test.ts test/mcp/server.test.ts test/cli/mcp.test.ts` and read the output. Expected red: every `src/multirepo/`-dependent test fails on a missing module or missing CLI/MCP subcommand, never a syntax error; the two snapshot tests fail on an array mismatch. Expected green from the start: S15's assertion inside `invariance.test.ts`. Record the failure count as the inventory later tasks must turn green. Do not write any file outside the nine listed above.

### Task 2. Foundational types, schema, gitignore and link helpers, and the sign-off seed script

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/multirepo/types.ts, src/multirepo/schema.ts, src/multirepo/gitignore.ts, src/multirepo/link.ts, scripts/seed-workspace-signoff.ts, test/scripts/seed-workspace-signoff.test.ts
**Covers:** none (enabling only — S9, S11, S14 also need Task 3/4/5's code and stay red until then)

Write `src/multirepo/types.ts` with exactly the type exports architecture.md's Interfaces section lists (`DetectedService`, `DependencyEdge`, `DetectResult`, `WorkspacePlan` with `services: { path: string; include: boolean }[]` per Global constraints, `CommitResult`) — no behavior, types only.

Write `src/multirepo/schema.ts` exporting `WorkspaceConfigSchema` with the four fields and defaults architecture.md specifies (`services: z.array(z.string())`, `docs_home: z.string()`, `stack_idle_timeout: z.number().int().positive().optional()`, `controller_cap: z.number().int().positive().default(5)`), following `src/config/schema.ts`'s plain `z.object` style — no `superRefine`/enum machinery needed here, this schema has no cross-field validation.

Write `src/multirepo/gitignore.ts` exporting `ensureGitignored(repoRoot: string, line: string): { added: boolean }`: read `<repoRoot>/.gitignore` (treat a missing file as empty content, not an error), append `line` with a trailing newline iff no existing line, trimmed, equals `line` trimmed exactly (never a substring check — Global constraints overrides architecture's looser wording here), and return whether it added one. Create the file if absent.

Write `src/multirepo/link.ts` exporting `readWorkspaceLink`, `writeWorkspaceLink`, `removeWorkspaceLink` exactly as architecture.md's Interfaces section signatures: the link file is `<serviceMainCheckout>/.maestro/workspace.link`, one line, the workspace main checkout's absolute path, trailing newline; `readWorkspaceLink` returns the trimmed content or `undefined` when the file is absent; `removeWorkspaceLink` is a no-op (not an error) when the file does not already exist.

Write `scripts/seed-workspace-signoff.ts`: an idempotent Node script (no shell dependency) exporting a `seed(destination: string): { workspace: string; cloneUrl: string }` function — `destination` is a parameter, not a hardcoded path, so the test below can point it at a disposable temp directory instead of mutating `.maestro/runs/signoff-486` as a side effect of running the suite. The function removes and rebuilds `destination`, calls `makeWorkspaceFixture()` from `test/helpers/workspace-fixture.ts`, copies `fixture.root` into `destination` with `fs.cpSync(..., { recursive: true })`, and returns `{ workspace, cloneUrl }` with the copied paths. A thin CLI wrapper at the bottom of the same file (guarded by `if (process.argv[1] === fileURLToPath(import.meta.url))` or equivalent) calls `seed(resolve(".maestro/runs/signoff-486"))` by default when run directly (`node scripts/seed-workspace-signoff.ts`) and prints the result as JSON — this replaces the inline `node -e '...'` one-liner `qa-plan.md`'s setup command currently uses, as a committed, reviewable asset. Do not edit `qa-plan.md` itself — note in this task's own commit message (not in `qa-plan.md`) that its setup command could point at `node scripts/seed-workspace-signoff.ts` instead of its inline form. `tsconfig.json` only includes `src/**`, so this file is not covered by `npm run typecheck`; its only check is the test below actually running it end to end.

Write `test/scripts/seed-workspace-signoff.test.ts` first (within this same task, since this asset has no entry in the S1–S19 inventory Task 1 owns): import `seed` and call it twice against a `tempDir()`-provided disposable directory (never the real `.maestro/runs/signoff-486`), asserting each call produces a fresh copy containing `acme-workspace` with `services/api`, `services/web`, `services/shared`, `services/worker`, `services/notes`, and a `remotes/billing.git` the returned `cloneUrl` resolves to; assert the returned object's both paths exist on disk after each call, and that a second call does not accumulate leftovers from the first (directory contents match a single fresh run).

Run `npm run test:file -- test/scripts/seed-workspace-signoff.test.ts` (new, must go green within this task) and `npm run typecheck`. Task 1's nine files stay red; do not touch them.

### Task 3. `detect.ts`: service detection, edge inference, ordering, re-detect diff

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/multirepo/detect.ts
**Covers:** S1, S2, S3, S4, S5, S13

Implement exactly architecture.md's "Deterministic dependency-order inference" and "detect() makes no git calls" and "Re-detect diff" decisions:

- `detectServices(workspaceRoot)`: for each direct child of `<workspaceRoot>/services`, it is a service iff `existsSync(join(child, ".git"))` — true for both a plain repo's `.git` directory and a worktree's `.git` file (no `statSync` branch needed; existence alone is the criterion per architecture); `configured` iff `existsSync(join(child, ".maestro", "config.yml"))`. Its return type is exactly `DetectedService[]` per architecture's Interfaces signature — it does not also return the skipped list. No `env`, no subprocess.
- `inferEdges(workspaceRoot, services)`: package signal — read each service's own `package.json` `name` once, then for every other service's `package.json`, a `dependencies`/`devDependencies` key matching that `name` is an edge `{ from: other, to: service, kind: "package", reason }` with a reason sentence naming the file and field (mirror the fixture's own `web package.json lists "@acme/shared" as a dependency`-style wording). OpenAPI signal — a service's `package.json.openapi` (or `.proto`) field names a path relative to its own directory; resolve that path and confirm it lies inside another detected service's own directory (not merely that the field exists) before emitting `{ from: service, to: other, kind: "openapi", reason }`. Scope matching to `services` passed in, not a full filesystem walk.
- `order(services, edges)`: Kahn's algorithm; at each step the ready set (in-degree zero, not yet placed) is sorted alphabetically by `path` and the first is placed; on exhaustion with remaining nodes, append them alphabetically to `cycle` and to the tail of the returned order, never throw.
- `detect(workspaceRoot)`: calls `detectServices`, separately lists `services/`'s direct children that `detectServices` did not include into `DetectResult.skipped` (this is where "skipped" actually lives, per architecture's `DetectResult` type — `detectServices` itself stays narrow), calls `inferEdges` and `order`, proposes `docsHome` as the absolute path `<workspaceRoot>/docs` by default, and when `<workspaceRoot>/.maestro/workspace.yml` already exists (read with the existing `yaml` dependency, validated loosely — invalid existing content should not throw `detect()` itself, treat as absent for diffing purposes), computes `diff.added`/`diff.removed`/`diff.unchanged` by relative path and carries over the prior confirmed order for unchanged services, inserting newly-added services at the first position consistent with their edges to already-ordered services, and carries `docsHome`/`stackIdleTimeout`/`controllerCap` from the existing file onto the top-level `DetectResult` fields (not nested under `diff`). No writes; `services/` absent returns `services: []`, not a throw.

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
**Wave:** 3
**Depends on:** Task 2
**Files:** src/multirepo/commit.ts
**Covers:** S6, S7, S10, S11, S12, S14, S15, S16, S19

Implement architecture.md's "Docs-home validation" and "commit() validates everything before writing anything" decisions, with the `WorkspacePlan.services: { path, include }[]` shape from Global constraints (no plan-carried `configured`):

- A local `isGitCheckout(path)` helper in this file (the walk-up-to-`.git` pattern generalized from `src/configure/surface.ts`'s `inMainCheckout`, not an import of that function — it is specifically about the *current* repo's *main* checkout, which is not what this needs); it must accept a `.git` directory or a `.git` file (worktree) as equally valid, matching `detectServices`' own criterion.
- `validateDocsHome(path)`: resolve to absolute, return `{ ok: true }` when `isGitCheckout` is true, else `{ ok: false, reason }` — never throw.
- `commit(workspaceRoot, plan, env)`, in this exact order: (1) validate `workspaceRoot`'s basename matches `/^.+-workspace$/`, is a git repo (`git(workspaceRoot, env, "rev-parse", "--is-inside-work-tree")`), and has a `services/` directory — throw before any write on failure; (2) call `validateDocsHome(plan.docsHome)` and throw its reason on failure (defense in depth for a hand-built plan that skipped the skill's own pre-check); (3) build a `WorkspaceConfigSchema`-validated object: `services` is every `plan.services` entry with `include: true`, in plan order, by path; `docs_home` is `plan.docsHome` made relative to `workspaceRoot` (e.g. `docs/`) when it resolves inside the workspace checkout, else left absolute; `stack_idle_timeout` from the plan when given; `controller_cap` defaulting to 5 — then write `<workspaceRoot>/.maestro/workspace.yml` with the existing `yaml` dependency; (4) `ensureGitignored(workspaceRoot, "services/")`, then `git add` + `git commit` the workspace repo's `workspace.yml` (and `.gitignore` if it changed) on its current branch, skip the commit call entirely when the resulting diff is empty (idempotent re-run — S19), and read `commitSha` via `git rev-parse HEAD`; (5) for every plan entry with `include: true`, re-read `configured` fresh from disk (`existsSync(<path>/.maestro/config.yml)` — never trust a plan-carried value, there is none) and, only when that disk read is true, call `writeWorkspaceLink` (from Task 2's `link.ts`) and `ensureGitignored` on that service's own `.gitignore` for its link file's path, recording each in `CommitResult.gitignoreChanges`, never running `git commit` inside a service checkout; an `include: true` entry whose disk read says `configured: false` is excluded with `reason: "declined"` too (it was never going to get a link regardless of plan intent, since nothing configured it); (6) for every service with a current link file that this run's confirmed `services` (the `include: true` set) does not name by path, call `removeWorkspaceLink`, recording it in `CommitResult.unlinked`, and report it under `CommitResult.excluded` — `reason: "declined"` when the plan explicitly lists that path with `include: false`, `reason: "removed"` when the plan's `services` array does not mention that path at all. Build and return the full `CommitResult` (`workspaceYmlPath`, `commitSha`, `linked`, `gitignoreChanges`, `excluded`, `unlinked`).

Run `npm run test:file -- test/multirepo/commit.test.ts test/multirepo/link.test.ts test/multirepo/invariance.test.ts` and `npm run typecheck`. S6, S7, S10, S11, S12, S14, S19 must go green; S16 (in `invariance.test.ts`) must also go green now that `commit()` exists; S15 must still be green (confirm, do not touch its assertion). Do not edit any test file.

### Task 6. CLI wiring: `maestro workspace <sub>`

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3, Task 4, Task 5
**Files:** src/cli/main.ts, src/cli/args.ts
**Covers:** S17

In `src/cli/args.ts`: add a `workspace` key to `SPECS` (the flag table around line 116–128, alongside `issue`/`pr`) with `json: { type: "boolean" }`, `name: { type: "string" }`, `plan: { type: "string" }` — `isCommand`/`main.ts`'s flag-allowlisting (around line 1401) reads from this table, so a `workspace` command without an entry here is rejected before it ever reaches `main.ts`'s switch. Add these four lines to the `USAGE` block, in the same two-space-indented, no-`maestro`-prefix style every other entry already uses (e.g. the existing `issue detect|setup` line), near the `issue`/`pr` entries:

```
  workspace detect [--json]
  workspace clone <url> [--name NAME]
  workspace validate-docs-home <path> [--json]
  workspace commit --plan FILE [--json]
```

In `src/cli/main.ts`: add a `case "workspace":` following the existing `issue <sub>`/`pr <sub>` grouping style (arity table keyed by subcommand, usage string on mismatch). `detect`, `clone`, and `validate-docs-home` run against `cwd`; `commit --plan FILE` reads a `WorkspacePlan` JSON document from `FILE` (matching the existing `task tree new --file plan.json` convention for file-based multi-field input). Plain `workspace detect` prints the scriptable report mockups/10-cli-detect-output.txt describes: each service with its configured/unconfigured state, skipped non-git children, proposed order, `cycle: (none)` or the cyclic paths, and docs home; `--json` prints the exact `DetectResult` fields with no reformatting, including `diff` only when present. `clone` prints the cloned path; `validate-docs-home` prints `ok` or the rejection reason; `commit` prints the `CommitResult` summary or `--json`.

Run `npm run test:file -- test/cli/workspace.test.ts` and `npm run typecheck`. S17 must go green; do not edit the test file. Also run `npm run test:file -- test/cli/cli.test.ts test/skills.test.ts` to confirm no regression in the existing usage-string tests (`test/skills.test.ts` scans `USAGE` for top-level commands referenced from plugin skills — the new `workspace` lines must match its `^  ([a-z][\w-]*)\b` pattern, which they do as written above).

### Task 7. MCP tools: `workspace_detect`, `workspace_clone`, `workspace_validate_docs_home`, `workspace_commit`

**Role:** dev
**Tier:** pool
**Wave:** 4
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

`workspace_detect`/`workspace_clone`/`workspace_validate_docs_home` run against `cwd` (same `cwd` the module already closes over for `feature_*` tools); `workspace_clone` and `workspace_commit` pass `getCtx().env` down to `clone()`/`commit()`. Each tool's `inputSchema` is a `z.object({...}).strict()` matching the shape above, with `plan` a nested `z.object` mirroring `WorkspacePlan` (`services: z.array(z.object({ path: z.string(), include: z.boolean() }))`, `docsHome: z.string()`, `stackIdleTimeout: z.number().optional()`, `controllerCap: z.number().optional()`).

Run `npm run test:file -- test/mcp/workspace.test.ts test/mcp/server.test.ts test/cli/mcp.test.ts` and `npm run typecheck`. S18 must go green, and the two snapshot tests Task 1 updated (`test/mcp/server.test.ts`, `test/cli/mcp.test.ts`) must now pass with the four new tool names included. Do not edit any test file.

### Task 8. Plugin skill: Workspace section in `/maestro:configure`

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 6, Task 7
**Files:** plugin/skills/configure/SKILL.md
**Covers:** none (no automated scenario; S20–S24 are the manual sign-off exercise of this section)

Add a new `## Workspace` section to `plugin/skills/configure/SKILL.md`, after the existing `## Services` section and before `## Feature workflow`, matching architecture.md's "Plugin skill" paragraph and the mockups: when the target directory's basename matches `*-workspace` (or the user says so), call `workspace_detect` and print its full summary (mockups/01-detect-summary.txt) before asking anything; then walk the result through the host's question tool in order — confirm/edit the proposed order (surfacing each edge's `reason` and any `cycle` warning, mockups/02 and 06), confirm/edit the docs home by calling `workspace_validate_docs_home` on whatever the user picks and re-asking the same question with the rejection reason inline on failure (mockups/03 and 07), never calling `workspace_commit` during this step; for each `configured: false` entry, ask configure-now-or-exclude (mockups/04) — dispatching the existing `/maestro:configure` flow for that repo when the user picks configure, which this skill already does elsewhere in this same file, not new F1 scope; and offer `workspace_clone` for a URL or path to add (mockups/05), looping back to a fresh `workspace_detect` after every clone. Once everything is confirmed, assemble a `WorkspacePlan` (`services: { path, include }[]`, no `configured` field) and call `workspace_commit`, then print its `CommitResult` (mockups/09-commit-success.txt), including the "Excluded from this workspace" section naming each excluded service, its reason, and how it can join later. Also cover the re-detect diff presentation (mockups/08-redetect-diff.txt) when `DetectResult.diff` is present.

This file's opening line and its "## AGENTS.md instructions" section both say "Never commit, edit other existing keys, or store credentials" / "Never commit" about this skill's other config edits (lines 8 and 84 as currently written) — add one sentence to the new `## Workspace` section making explicit that `workspace_commit` is the one exception: it commits only `.maestro/workspace.yml` (and the workspace repo's own `.gitignore`, if changed) inside the *workspace* repo itself; every other edit this skill makes (`config.yml`, `AGENTS.md`, a service's own `.gitignore` for its link file) stays uncommitted, exactly as before.

No test file: this is a prose skill document, verified by the manual sign-off scenarios S20–S24 the qa-plan already defines against `scripts/seed-workspace-signoff.ts`'s output, not by this plan's tasks. Run `npm run typecheck` only (no source changed) to confirm nothing else broke.

### Task 9. Docs: workspace section in `docs/setup.md`

**Role:** tech-writer
**Tier:** pool
**Wave:** 5
**Depends on:** Task 6, Task 7
**Files:** docs/setup.md
**Covers:** none

Add a new subsection documenting the `maestro workspace <sub>` CLI group and the `/maestro:configure` workspace walkthrough: what `.maestro/workspace.yml` contains (`services`, `docs_home` — relative when inside the workspace checkout, absolute otherwise — `stack_idle_timeout`, `controller_cap`, default 5), what `.maestro/workspace.link` is and that it is deliberately uncommitted in a service's own repo, and that `services/` gets added to the workspace repo's own `.gitignore` automatically. Place it near this file's existing services/multiplexer configuration material (follow the file's existing heading structure; this role's access is `docs` per `.maestro/config.yml:4`'s `docs_paths: ["docs/**"]`, so it only writes this file). Do not edit `src/`, `test/`, or `plugin/`.

Run `npm run typecheck` only (no source changed) to confirm nothing else broke.

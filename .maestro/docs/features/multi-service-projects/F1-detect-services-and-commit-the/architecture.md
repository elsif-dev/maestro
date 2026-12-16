# Architecture: Detect services and commit the workspace repo
**Status:** Approved
**Feature:** F1 Detect services and commit the workspace repo (#486)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@f0bb62e
**User-visible:** yes — a human runs `/maestro:configure` against a workspace repo and interactively confirms or edits the detected services, their order and the docs home via `AskUserQuestion` before anything is written; the walkthrough itself, not just its end state, is what this feature delivers.

Sign-off will exercise the plugin skill (not a web UI) against a throwaway workspace:
- **Seed data:** a fresh `<x>-workspace` directory built like `test/helpers/workspace-fixture.ts` (`makeWorkspaceFixture`) — two configured services (`api`, `web`), two unconfigured (`shared`, `worker`), one non-git directory (`notes`), a local-filesystem clone source (`billing`), and planted `package.json`/`openapi.yaml` dependency signals. Use the fixture helper directly or a hand-built copy of the same shape; no network access.
- **Accounts:** none — clone-by-URL is exercised with a local filesystem path, not a real remote host; no GitHub auth is needed for F1 itself.
- **Flags:** none.
- **Services:** none started; this is a git- and filesystem-only flow, no stacks (F12) or ports (F7) are touched.
- **Stubs and reset:** no stubs needed. Reset by discarding the temp workspace directory after each sign-off pass; `commit` must be safe to run against a fresh copy of the same seed repeatedly.
- **Setup command:** none beyond creating the seed directory above; point `/maestro:configure` at that workspace root.
- **Scenarios to reach:** (1) first-time detect+confirm+commit over the full seed; (2) decline configuring an unconfigured service and confirm it is excluded and link-file-less; (3) clone the `billing` fixture by local path and see it appear in the next detect; (4) re-run detect after adding/removing a service under `services/` and confirm the diff preserves the prior confirmed order and docs home for unchanged entries; (5) reject a non-git docs-home path and confirm setup blocks until a git-backed one is chosen.

## Decisions

### Module placement: `src/multirepo/` as a pure core, thin CLI/MCP shells
A new module tree `src/multirepo/` holds all F1 logic as pure functions taking paths/strings/env as arguments (no `process.env`, per `AGENTS.md`). `src/cli/main.ts` and `src/mcp/tools.ts` each get a thin wrapper that parses arguments/schema and calls the same core functions, mirroring the existing `src/feature/surface.ts` + `feature_*` MCP tool pattern. The on-disk file stays `.maestro/workspace.yml` exactly as the PRD names it — only the *internal module directory* avoids the word "workspace".

Rejected: naming the module `src/workspace/`. `workspace` already has an established, different meaning across this codebase: `CmuxRef.workspace` and `cmux.ts`'s `workspace create/list` (a mux tab/session), `runs.workspace` in `src/store/migrations.ts`/`store.ts` (the `QueueLock.workspace` column), and `workspaceFor()` in `src/dispatch/launch.ts` (resolving a run's mux workspace). Reusing the name for "the `<x>-workspace` git repo and its detected services" would make greps and imports ambiguous between two unrelated concepts in the same codebase. `src/multirepo/` (the name the already-merged fixture and supporting-task table use: "Multi-repo temp-git fixture") avoids the collision while still reading naturally next to `src/multirepo/workspace.yml`-writing code.

### Deterministic dependency-order inference: Kahn's algorithm, alphabetical tie-break, cycles kept but flagged
`detect()` builds a dependency graph from two signals, scoped to services detected in this same run:
- **Package signal:** for each configured-or-about-to-be-configured service with a `package.json`, read its `name` field once up front; then for every other detected service's `package.json`, an entry in `dependencies` or `devDependencies` whose key matches that `name` is a "depends on" edge (this is exactly the convention `makeWorkspaceFixture`'s `web`/`worker` → `shared` edges encode).
- **OpenAPI/proto signal:** a service's `package.json` may carry an `openapi` (or, by the same convention, `proto`) field naming a path to another detected service's spec file, relative to the dependent service's own directory; resolving that path to a detected service's directory is a "depends on" edge (the fixture's `web` → `api` edge via `openapi: "../api/openapi.yaml"`).

Both signals produce a `DependencyEdge` — `{ from, to, kind, reason }` — meaning "`from` depends on `to`" (consumer → provider), with `reason` a full sentence fragment naming the file and field that produced it (e.g. `web/package.json lists "@acme/shared" as a dependency`, or `web/package.json "openapi" field points at ../api/openapi.yaml`), exactly the wording the UX's detect summary (`mockups/01-detect-summary.txt`) and cycle warning (`mockups/06-cycle-warning.txt`) print per edge. `DetectResult.edges` carries every edge found so the skill and the plain CLI printer can render "depends on X (reason)" without recomputing anything. `order()` runs Kahn's algorithm over these edges: at each step, the ready set (in-degree zero, not yet placed) is sorted alphabetically by the service's relative path and the first is placed. Ties are broken alphabetically, not by edge count or fixture-specific heuristics, because the PRD's own fixture comment states "any topological order of `edges` is equally valid" — nothing requires matching the fixture's exact sequence, only a valid topological one. A cycle (if any node never reaches in-degree zero) is not an error: the remaining cyclic nodes are appended in alphabetical order at the end of the proposal, and `detect()`'s result carries a `cycle: string[]` field (the cyclic service paths) so the caller surfaces a warning instead of silently guessing or refusing — the skill derives the cycle's narrative (`mockups/06-cycle-warning.txt`'s "depend on each other... neither can go strictly before the other") by filtering `edges` down to pairs where both ends are in `cycle`, rather than `order()` producing a second, separately worded explanation of the same edges. The user always confirms or edits the proposed order before `commit()` writes anything (PRD Risk: "a wrong proposal is correctable, not silently acted on").

Rejected: failing `detect()` outright on a cycle. That would turn an inference-quality problem (explicitly flagged as unverified in the PRD's Risks) into a hard setup blocker, when the PRD's own mitigation is human confirmation, not infallible inference.

### `detect()` makes no git calls; "is a git repo" is a plain filesystem check
`detectServices(workspaceRoot)` takes no `env` and never shells out: a child of `services/` counts as a service iff `existsSync(join(child, ".git"))` (true for both a normal repo's `.git` directory and a worktree's `.git` file), and `configured` is `existsSync(join(child, ".maestro", "config.yml"))`. Reading `package.json`/`openapi.yaml` for edge inference and reading an existing `.maestro/workspace.yml` for the re-detect diff are likewise plain `readFileSync` calls. `detect()` as a whole therefore needs no `env` parameter at all — only `clone()` and `commit()`, which actually invoke `git`, take one.

Rejected: shelling out to `git rev-parse --is-inside-work-tree` per child to decide "is a git repo." It is strictly more expensive and no more correct than the `.git` existence check for this purpose (distinguishing a real repo from `services/notes`, a plain directory with no `.git` at all), and would make `detect()` — meant to be cheap enough to re-run on every `/maestro:configure` invocation and from the non-interactive CLI — needlessly spawn one subprocess per detected child.

### Re-detect diff: fresh scan, merged against the prior confirmed order
Every `detect()` call does a full, fresh filesystem scan and a full fresh order computation, independent of any existing `workspace.yml`. When `workspace.yml` already exists, `detect()` additionally diffs the fresh service list against `workspace.yml`'s `services` by relative path: services present now but not in `workspace.yml` are reported under `diff.added`; services in `workspace.yml` but no longer present under `services/` are reported under `diff.removed`; every other previously-confirmed service is reported under `diff.unchanged` so the skill can state, in as many words, that those specific services were left alone rather than the user having to infer it from the absence of a message (`mockups/08-redetect-diff.txt`: "Unchanged (services/api, services/shared, services/web): kept in exactly the order you confirmed before"). For the proposed order and docs home returned to the caller:
- Services that exist in both the fresh scan and the prior `workspace.yml` keep their **prior confirmed relative order** among themselves, unchanged.
- Newly added services are inserted using the fresh Kahn's-algorithm order, placed relative to the existing services at the first position consistent with their edges to already-ordered services (i.e., the merge treats the prior order as a pre-seeded partial order and only lets fresh edges place the new nodes).
- `docsHome`, `stackIdleTimeout` and `controllerCap` are carried over unchanged from the existing `workspace.yml` into the same-named top-level fields of `DetectResult` (not nested under `diff`, since they describe the whole proposal, not the service-list delta) so the skill can show them as already-decided-but-still-editable (`mockups/08-redetect-diff.txt`: "carried over from your prior confirmation... edit them here if anything has changed"); when no prior `workspace.yml` exists, `controllerCap` is simply the schema's default (5) and `stackIdleTimeout` is absent, exactly as a first-time `detect()` already returns.
- Removed services are dropped from the proposed order entirely (they can only appear in `diff.removed`).

Rejected: recomputing the order from scratch on every re-detect and ignoring the prior confirmation. The PRD is explicit that re-detection "leaves the user's prior confirmed dependency order and docs-home choice intact for what's unchanged" — silently reordering unrelated, unchanged services every time a sibling service is added would make the confirm step for "no-op" service churn, which defeats the point of persisting a confirmed order.

### `clone()` delegates straight to `git clone`, including for local filesystem paths
`clone(workspaceRoot, url, name, env)` derives `name`, when omitted, from the URL/path's basename with a trailing `.git` or `/` stripped (`https://host/org/billing.git` → `billing`, the fixture's local `.../billing.git` bare repo → `billing`, a plain local path `/tmp/x/billing` → `billing`) — the same convention `git clone` itself uses to pick a default directory name, so the result matches what a human typing `git clone <url>` by hand would expect. It then resolves a destination `<workspaceRoot>/services/<name>` and checks `existsSync(destination)` **before** invoking git: if the destination already exists, `clone()` throws immediately naming the conflicting path, rather than letting `git clone` fail with its own (less specific, and in some git versions, partially-written-directory-leaving) error, or silently cloning into/over something already there. Only once that check passes does it run `gitAsync(workspaceRoot, env, "clone", url, destination)` (reusing `src/worktree/worktree.ts`'s existing wrapper). `git clone` already accepts a local filesystem path identically to a remote URL, so no branching logic is needed for the local-path case the PRD requires tests to exercise (`makeWorkspaceFixture`'s `cloneUrl` is a bare repo at a filesystem path for exactly this reason). After a successful clone, `clone()` calls the same gitignore-ensure helper `commit()` uses, so `services/` is guaranteed ignored in the workspace repo's `.gitignore` as soon as anything is cloned into it, not only at final commit time.

Rejected: a custom filesystem-copy path for local sources, or shelling out differently for `file://` vs. plain paths. Git already normalizes both, and introducing a second code path for "local" clones would be an untested, unnecessary special case.

### `commit()` validates everything before writing anything, then writes workspace.yml, commits it, and writes/removes per-service link files
`commit(workspaceRoot, plan, env)` takes the user-confirmed plan (`services[]` with path and order position, `docsHome`, `stackIdleTimeout`, `controllerCap`) and:
1. **Validates the workspace repo shape:** `workspaceRoot`'s basename matches `/^.+-workspace$/`, it is a git repo (`git rev-parse --is-inside-work-tree`), and it has a `services/` directory. Any failure throws before any write.
2. **Validates the docs home** by calling the same `validateDocsHome()` the skill already called interactively (see the dedicated decision below) — as defense in depth for a hand-built `WorkspacePlan` file passed to the non-interactive CLI, which may never have gone through the skill's own pre-check at all.
3. **Writes `.maestro/workspace.yml`** in the workspace main checkout: `services` (paths relative to the workspace main checkout, in the confirmed order), `docs_home` (also relative to the workspace main checkout when it is inside it, absolute otherwise), `stack_idle_timeout`, and `controller_cap` (default 5), validated against a zod schema (`WorkspaceConfigSchema`, mirroring `src/config/schema.ts`'s style) before it is serialized with the existing `yaml` dependency.
4. **Commits** `workspace.yml` (and the workspace repo's own `.gitignore`, if `ensureGitignored` had to add `services/` to it) to the workspace repo's current branch (expected to be main, since this is an interactive one-time setup step run directly in the workspace main checkout — unlike F5's contract commits, there is no project worktree contending for `HEAD` here, so no lock or short-lived worktree is needed). The resulting commit's sha is read back via `git rev-parse HEAD` and returned as `CommitResult.commitSha`.
5. **Writes a link file** (see below) into `.maestro/` for every service in the plan that is `configured` (has `.maestro/config.yml` and was not declined), appending that link file's path to that service's own root `.gitignore` if it is not already present (plain substring check on the read file content; tests then assert the result really is ignored via `git check-ignore`, which is the behavior that matters). This `.gitignore` edit is **deliberately left uncommitted** in the service's own repo — `commit()` never runs `git commit` inside a service checkout, only inside the workspace repo itself (see Rejected, below) — and `CommitResult.gitignoreChanges` records this per entry so the commit summary can say so explicitly (`mockups/09-commit-success.txt` lists each service's `.gitignore` line under its own heading, separately from "Committed to acme-workspace main").
6. **Removes a stale link file**, if one exists, for any service the plan does not confirm as a member (declined-when-unconfigured, or dropped in a re-detect's `removed` set). This keeps a service's `.maestro/` free of a link pointing at a workspace it is no longer part of; it is not explicitly required by a PRD acceptance criterion but follows directly from "it cannot join a project until configured and re-detected" and from F7's missing-link fallback behavior, so a stale link should never linger past a confirmed removal. **Assumption to verify in build:** add a test that re-detects after removing a previously-configured service and asserts its link file is gone.

`CommitResult` also names every excluded service and why (`excluded: { path, reason: "declined" | "removed" }[]`), matching the commit summary's "Excluded from this workspace" section (`mockups/09-commit-success.txt`), which states, per excluded service, that it stays on disk untouched and how it can join later.

Every step after validation is independently safe to re-run: re-running `commit()` against the same plan recomputes and rewrites `workspace.yml` (idempotent write), re-adds the same `.gitignore` line only if missing, and re-writes link files that already match. No partial-write recovery state is needed because there is nothing to roll back — see Failure handling.

Rejected: a single all-or-nothing git commit spanning both the workspace repo and every service's `.gitignore` change. Each service repo is its own independent git history; there is no multi-repo atomic commit primitive to reach for, and the PRD does not ask for one (`.gitignore` changes are explicitly meant to be local, uncommitted-by-the-workspace-feature changes to each service's own tracked `.gitignore` — the service owner commits that themselves in their own workflow, on their own schedule, possibly bundled with the `.maestro/config.yml` commit from configuring that service in the first place).

### Docs-home validation is its own core function and tool, called before any plan exists
`validateDocsHome(path): { ok: true } | { ok: false; reason: string }` lives in `src/multirepo/commit.ts` (no new file needed for one function) and resolves `path` to absolute, then confirms it is a git checkout via the shared `isGitCheckout(path)` helper (see Reuse). It is exposed as its own CLI command (`maestro workspace validate-docs-home <path> [--json]`) and MCP tool (`workspace_validate_docs_home { path }`), and `commit()` calls it internally as step 2 above rather than duplicating the check.

This has to be a standalone call, not a `commit`-dry-run flag: the UX's docs-home question (`mockups/03-ask-docs-home.txt`, rejected in `mockups/07-docs-home-rejected.txt`) is asked and re-asked in the middle of the first-time walkthrough — step 2 of 4 in the flow (order → docs home → configure-or-exclude → add-service) — well before the skill has decided service membership, order, or whether to clone anything else. There is no complete `WorkspacePlan` yet at that point for a `commit`-dry-run to validate against, and building one just to exercise a docs-home check it doesn't otherwise need would be backwards.

Rejected: folding this into a `commit(..., { dryRun: true })` mode. That would force the skill to assemble a provisional (possibly incomplete or soon-to-change) plan purely to ask one question about a single field, and would make `commit()`'s contract — "validate, then write" — ambiguous about whether a dry run is also expected to validate the workspace-repo shape and every service's inclusion, none of which the docs-home step has an answer for yet.

### Link file: `.maestro/workspace.link`, one line, the workspace main checkout's absolute path
A confirmed service's link file is `.maestro/workspace.link`, plain UTF-8 text, containing exactly one line: the workspace repo's main-checkout absolute path, trailing newline. `readWorkspaceLink(mainCheckout)` in `src/multirepo/link.ts` is the one function that reads it, returning the trimmed path or `undefined` when the file is absent; it never searches any other location, matching F2's "found only by resolving `findMainCheckout(cwd)` and reading that checkout's own `.maestro/` link file — never by searching elsewhere."

A single-line absolute path is deliberately the whole format: F1 needs nothing more, and F2 (workspace store path) and F7 (ports) only need this same one path to then call `findMainCheckout`/`openStore` *at the workspace side*. If a later feature needs more per-link fields, it can still treat the file's first line as the path and extend downward without an incompatible rewrite; this doc does not promise a extensible encoding beyond "the first line is the path," since nothing in F2–F7 asks for one.

Rejected: a YAML/JSON link file. The project's two runtime dependencies are `yaml` and `zod`; using either for a single string field is pure overhead for both the writer and every future reader, and would also need its own corruption/parse-error handling that a one-line path file doesn't.

### MCP tools and CLI subcommands target `cwd`/an explicit path directly, never through `getCtx()`/`buildCtx()`
The MCP server's `getCtx(cwd?)` and the CLI's `buildCtx(cwd, ...)` both call `loadConfig`, which requires `.maestro/config.yml` to already exist at the target checkout (`src/config/load.ts:205`). A brand-new `<x>-workspace` directory — the whole point of `detect`/`clone`/`commit` — has no `.maestro/config.yml` yet, and may never get the workspace repo's own one written before `workspace_commit` runs. So:
- Each of the four MCP tools (`workspace_detect`, `workspace_clone`, `workspace_validate_docs_home`, `workspace_commit`) takes an optional `cwd?: string` input field and resolves the target directory as `a.cwd ?? cwd` (the server's own cwd, used only as the default) — the same convention `signoff_open` and `issue_relink` already use in `src/mcp/tools.ts` (`a.cwd ?? cwd` / `a.worktree ?? cwd`, #387). None of the four calls `getCtx()`; `clone`/`commit`'s `env` argument comes from the same raw, config-independent `env` already threaded into `createServer` for config-independent tools (the `bugEnv` parameter `createServer(getCtx, cwd, bugEnv, ...)` already carries for bug-report tooling), not from `getCtx().env`.
- The CLI's `maestro workspace detect|clone|validate-docs-home|commit` subcommands are handled as their own early-return branch in `src/cli/main.ts`'s `runCommand`, alongside the existing `config`/`configure` branches that already run *before* `buildCtx(cwd, ...)` is called (`src/cli/main.ts:311-334`) — not inside the general branch that builds a `Ctx` (and therefore calls `loadConfig`) for every other command. They resolve their own target directory from `--cwd`/positional arguments and `io.cwd`/`io.env` directly, the same inputs `buildCtx` itself would otherwise consume.

Rejected: requiring the workspace directory to already have a `.maestro/config.yml` (e.g. by asking the user to run `maestro init`-equivalent first, or by having the skill write a stub config before calling `workspace_detect`). That would invert the PRD's own flow — `/maestro:configure` run against a workspace is supposed to be what *creates* the workspace's committed state, not something gated behind a config file this feature has no other reason to need.

## Reuse

- `git`/`gitAsync` from `src/worktree/worktree.ts:23-56` for every git operation (`clone`, `add`, `commit`, `rev-parse`). No new process-spawning wrapper is added.
- The walk-up-to-`.git` pattern from `src/configure/surface.ts`'s `inMainCheckout` is generalized into a small shared `isGitCheckout(path)` used by both the docs-home check and the workspace-repo check; `inMainCheckout` itself is not imported (it is specifically about the *main* checkout of the *current* repo), but the pattern is reused rather than reinvented.
- `src/config/schema.ts`'s zod style (plain `z.object` with explicit, documented fields and defaults) is followed for `WorkspaceConfigSchema`; the existing `yaml` dependency is reused for reading/writing `workspace.yml`, with no new YAML library.
- `test/helpers/workspace-fixture.ts`'s `makeWorkspaceFixture` (already merged, #509/task #484) is the seed fixture for every F1 test — it already plants exactly the configured/unconfigured/non-git/clone/dependency-edge/order shape F1's tests need; F1 adds no second fixture.
- The CLI's existing multi-subcommand grouping (`issue <sub>`, `pr <sub>`) in `src/cli/main.ts`/`src/cli/args.ts` is the template for the new `workspace <sub>` group; `src/mcp/tools.ts`'s `guarded(() => ...)` + `server.registerTool(name, { description, inputSchema }, handler)` pattern (used throughout, e.g. `feature_new`) is the template for the new MCP tools.
- **None exist for:** `.gitignore` reading/appending, git-clone-into-`services/`, topological sort, or link-file read/write. `src/configure/manifest.ts` is the only other `.gitignore`-adjacent code in the repo, and it only *documents* a convention (the branch-only-bugs rule text) rather than writing `.gitignore` itself — so F1's `ensureGitignored(path, line)` helper is net new, kept in `src/multirepo/gitignore.ts`, and is the only place in the codebase that edits a `.gitignore` file programmatically.

## Interfaces

All of `src/multirepo/*.ts` is pure core (no `process.env`; `env: Record<string,string>` is always an argument):

```ts
// src/multirepo/types.ts
export type DetectedService = {
  path: string;            // relative to workspace main checkout, e.g. "services/api"
  configured: boolean;     // has .maestro/config.yml
};
export type DependencyEdge = {
  from: string;             // consumer's path
  to: string;                // provider's path
  kind: "package" | "openapi";
  reason: string;            // full-sentence fragment: which file, which field, what it said
};
export type DetectResult = {
  services: DetectedService[];       // every git repo directly under services/, non-git children skipped
  skipped: string[];                 // non-git children of services/, e.g. ["services/notes"]
  edges: DependencyEdge[];           // every inferred edge, with its reason; the basis for order() and for cycle's narrative
  order: string[];                   // proposed order, by `path`, from order()
  cycle: string[];                   // non-empty only when order() found a cycle; these paths are appended alphabetically
  docsHome: string;                  // proposed docs home, absolute path; "<workspace>/docs" by default
  stackIdleTimeout?: number;         // carried over from an existing workspace.yml, else absent
  controllerCap: number;             // carried over from an existing workspace.yml, else the schema default (5)
  diff?: { added: string[]; removed: string[]; unchanged: string[] }; // present only when workspace.yml already existed
};
export type WorkspacePlan = {
  services: { path: string; include: boolean }[]; // user-confirmed/edited membership + order (array order = plan order)
  docsHome: string;         // absolute or workspace-relative; validated by commit()
  stackIdleTimeout?: number;
  controllerCap?: number;  // default 5
};
export type CommitResult = {
  workspaceYmlPath: string;
  commitSha: string;
  linked: string[];                                             // service paths that got (or already had) a current link file
  gitignoreChanges: { repo: string; line: string; added: boolean }[]; // added: false means the line was already present; `repo` is the workspace repo or a service path
  excluded: { path: string; reason: "declined" | "removed" }[];
  unlinked: string[];                                           // stale link files removed this run
};

// src/multirepo/detect.ts
export function detectServices(workspaceRoot: string): DetectedService[];
export function inferEdges(workspaceRoot: string, services: DetectedService[]): DependencyEdge[]; // package + openapi/proto signals
export function order(services: DetectedService[], edges: DependencyEdge[]): { order: string[]; cycle: string[] };
export function detect(workspaceRoot: string): DetectResult; // composes detectServices + inferEdges + order + diff against existing workspace.yml; no env, no git calls

// src/multirepo/clone.ts
export function clone(workspaceRoot: string, url: string, name: string | undefined, env: Record<string, string>): Promise<{ path: string }>;

// src/multirepo/commit.ts
export function validateDocsHome(path: string): { ok: true } | { ok: false; reason: string };
export function commit(workspaceRoot: string, plan: WorkspacePlan, env: Record<string, string>): CommitResult;

// src/multirepo/link.ts
export function readWorkspaceLink(mainCheckout: string): string | undefined;
export function writeWorkspaceLink(serviceMainCheckout: string, workspaceMainCheckout: string): void;
export function removeWorkspaceLink(serviceMainCheckout: string): void;

// src/multirepo/gitignore.ts
export function ensureGitignored(repoRoot: string, line: string): { added: boolean }; // appends `line` to repoRoot/.gitignore iff not already present

// src/multirepo/schema.ts
export const WorkspaceConfigSchema = z.object({
  services: z.array(z.string()),             // relative paths, in confirmed order
  docs_home: z.string(),
  stack_idle_timeout: z.number().int().positive().optional(),
  controller_cap: z.number().int().positive().default(5),
});
```

CLI (`src/cli/main.ts`, following the `issue <sub>` grouping style; usage line added to `src/cli/args.ts`):
```
maestro workspace detect [--json]
maestro workspace clone <url> [--name NAME]
maestro workspace validate-docs-home <path> [--json]
maestro workspace commit --plan FILE [--json]   # FILE is a WorkspacePlan JSON document
```
`detect`, `clone` and `validate-docs-home` run against `cwd` (expected to be the workspace main checkout) and, like their MCP counterparts, never build a `Ctx` or call `loadConfig` — they are handled as an early-return branch in `runCommand` alongside the existing `config`/`configure` branches, before `buildCtx` runs, since the target workspace directory has no `.maestro/config.yml` yet. `commit --plan FILE` is deliberately file-based rather than a long flag list: the plugin skill writes the user-confirmed plan to a temp file after its `AskUserQuestion` loop, matching how other multi-field CLI inputs in this codebase (e.g. `task tree new --file plan.json`) are passed. Plain `maestro workspace detect` prints a flat, scriptable report (`mockups/10-cli-detect-output.txt`): each service with its `configured`/`unconfigured` state, the skipped non-git children, the proposed order by path, `cycle: (none)` or the cyclic paths, and `docsHome`; `--json` prints the exact `DetectResult` shape (including `diff` only when a prior `workspace.yml` existed to compare against) with no reformatting — the plain output is a rendering of the same fields, not a different query.

MCP (`src/mcp/tools.ts`, same `guarded(() => ...)` wrapper as `feature_*` tools; each takes an optional `cwd` resolved as `a.cwd ?? cwd`, the `signoff_open`/`issue_relink` convention, so the target can be a workspace directory with no `.maestro/config.yml` of its own — see the dedicated decision above):
```
workspace_detect              { cwd?: string }                                      -> DetectResult
workspace_clone                { cwd?: string, url: string, name?: string }          -> { path: string }
workspace_validate_docs_home   { cwd?: string, path: string }                        -> { ok: true } | { ok: false, reason: string }
workspace_commit               { cwd?: string, plan: WorkspacePlan }                  -> CommitResult
```

Plugin skill (`plugin/skills/configure/SKILL.md`): add a "Workspace" section that, when the target directory looks like `<x>-workspace` (or the user says so), calls `workspace_detect` and prints its full summary before asking anything (`mockups/01-detect-summary.txt`), then walks the result through `AskUserQuestion` in order: confirm/edit the proposed order (surfacing `edges`' reasons and any `cycle` warning); confirm/edit the docs home, calling `workspace_validate_docs_home` on whatever the user picks and re-asking the same question with the rejection reason inline if it fails (`mockups/07-docs-home-rejected.txt`), without calling `workspace_commit` at all; for each `configured: false` entry, ask configure-now-or-exclude (dispatching the existing `/maestro:configure` flow for that repo when the user picks configure, not part of F1); and finally offer `workspace_clone` for a URL or path the user wants added, looping back to a fresh `workspace_detect` after every clone. Once everything is confirmed, the skill assembles a `WorkspacePlan` and calls `workspace_commit`, then prints its `CommitResult` (`mockups/09-commit-success.txt`).

## Data flow

1. `/maestro:configure` is run against a directory. The skill recognizes a workspace shape (basename matches `*-workspace`, or a `services/` directory exists) and calls `workspace_detect`.
2. `workspace_detect` → `detectServices` (lists `services/*` git repos, skips non-git children into `skipped`) → `inferEdges` (package + OpenAPI signals, scoped to this run's detected services, each edge carrying a `reason`) → `order()` (Kahn's algorithm, alphabetical tie-break, cycle flagged) → diff against an existing `.maestro/workspace.yml`, if present (`diff.added`/`diff.removed`/`diff.unchanged`, plus carried-over `docsHome`/`stackIdleTimeout`/`controllerCap`) → `DetectResult` returned to the skill.
3. The skill presents the result via `AskUserQuestion`: confirm/edit membership and order per service (with `edges`' reasons shown per dependency and `cycle` called out if non-empty), confirm/edit the docs home — calling `workspace_validate_docs_home` synchronously and re-asking on rejection, never calling `workspace_commit` during this step — offer to configure any `configured: false` entry (dispatching the existing `/maestro:configure` flow for that repo, not part of F1), offer `workspace_clone` for additional services. Any clone loops back to step 2 (re-detect) before the plan is finalized.
4. Once confirmed, the skill assembles a `WorkspacePlan` and calls `workspace_commit`.
5. `commit()` re-validates the workspace repo shape and the docs home (via the same `validateDocsHome` the skill already called), writes and validates `.maestro/workspace.yml` against `WorkspaceConfigSchema`, commits it (plus the workspace repo's own `.gitignore`, if `ensureGitignored` changed it) to the workspace repo, and for each confirmed, configured service writes `.maestro/workspace.link` and appends to that service's own `.gitignore` — left uncommitted there — (removing a stale link for any service dropped from membership). It returns a `CommitResult` naming the commit sha, every `.gitignore` line touched (and whether it was newly added or already present) per repo, every excluded service and why, and every stale link removed.
6. Nothing downstream (F2's store, F7's ports) is touched by F1; they later read `.maestro/workspace.link` themselves via `readWorkspaceLink`, independently of this flow.

## Failure handling

- **Docs home is not a git checkout:** `validateDocsHome()` returns `{ ok: false, reason }` rather than throwing, so the skill can re-ask the same question inline (`mockups/07-docs-home-rejected.txt`) without unwinding anything; `commit()` calls the same function and does throw, since by the time `commit()` runs there is no further question left to re-ask. The default `docs/` inside the already-validated workspace repo always passes, so this can only reject a user-chosen alternative.
- **Workspace directory doesn't look like `<x>-workspace`, isn't a git repo, or has no `services/`:** `commit()` throws before any write; `detect()` itself does not require the `-workspace` suffix (it can run read-only against any directory with a `services/` folder, letting the skill show a proposal even before the user renames a brand-new repo) but returns an empty `services: []` when `services/` is absent, rather than throwing, so the skill can offer to create it.
- **Clone fails** (bad URL/path, auth failure, etc.): `clone()` propagates git's own stderr via the existing `WorktreeError` thrown by `gitAsync`; nothing is written to `workspace.yml` or any `.gitignore`, and no partial destination directory is left registered anywhere (git itself may leave a partial clone directory on disk, which is git's own documented behavior, not something F1 needs to clean up — the next `detect()` would surface it as an unconfigured, non-functioning child only if it happens to still look like a git repo). A destination that already exists under `services/<name>` is rejected by `clone()` itself, before git ever runs, naming the conflicting path.
- **Dependency cycle during order inference:** not a failure — `order()` returns the cyclic nodes in `cycle`, appended alphabetically at the end of the proposed order, and the skill is expected to surface that list to the user as a warning (PRD Risk: inference quality is unverified, correctable via confirmation, not a hard stop).
- **A service under `services/` is a git repo without `.maestro/config.yml`:** reported with `configured: false`, included in `detect()`'s `services` list so the skill can offer to configure it; `commit()` refuses to write a link file for any entry not marked `include: true` in the plan, regardless of `configured`, so a user can also decline to configure one and exclude it outright.
- **Partial writes across `commit()`'s steps:** none of `commit()`'s writes depend on each other succeeding atomically across repos (each repo's own git history is independent), and every step is idempotent (re-writing `workspace.yml` with the same content is a no-op commit-wise beyond an empty diff being skipped; `ensureGitignored` is a no-op when the line is already present; writing or removing a link file is a plain overwrite/unlink). If `commit()` throws partway through step 5 (link files), the workspace repo's `workspace.yml` commit from step 3–4 has already landed; re-running `commit()` with the same plan finishes the remaining link files without re-committing `workspace.yml` unnecessarily. No rollback or transaction log is needed given this re-run safety.
- **The workspace directory has no `.maestro/config.yml`, ordinarily or ever before the first commit:** every `workspace_*` MCP tool and `workspace` CLI subcommand is reached without calling `getCtx()`/`buildCtx()`/`loadConfig()` at all (see the dedicated decision above), so a missing config there is never an error condition for F1 — it's the expected starting state. This is distinct from the docs-home and workspace-repo-shape checks above, which do fail when their own target is wrong; a missing config.yml in the *workspace* directory specifically is never checked for and never blocks anything.
- **Single-repo invariance (no link file, or a link file present but unrelated code paths):** `loadConfig` (`src/config/load.ts:187-308`), every store-path call site (`join(mainCheckout, '.maestro', 'maestro.db')`), and `trackerFor` (`src/tracker/select.ts:9-27`) import nothing from `src/multirepo/`. This is proved two ways: (1) a static test that reads the source text of `src/config/load.ts`, `src/store/*.ts`, and `src/tracker/select.ts` and asserts none contains `from "../multirepo` (or the equivalent relative import), so no future edit can silently wire one in; (2) a behavioral test using `makeWorkspaceFixture`'s `api` service — after `commit()` writes its link file, `loadConfig`, `trackerFor`, and the store-path join are run against that service's checkout and asserted to produce the exact same result as before `commit()` ran, proving the link file's mere existence changes nothing for these three paths (only F7/F12, not F1, are allowed to branch on it).

## Risks

- **Order-inference quality is unverified** (carried from the PRD's own Risks). The alphabetical tie-break and cycle-append choices here are this architecture's specific, testable behavior for that risk, but whether the two chosen signals (package-name matching, `openapi`/`proto` field convention) generalize beyond this PRD's fixture to real services using different conventions (lockfile-only, scoped-but-unpublished package names, OpenAPI specs discovered by file glob rather than an explicit field) is unverified and explicitly the user's to correct via confirmation, not something this design claims to get right unattended.
- **Cycle-append is an assumption, not a PRD requirement.** The PRD only says setup "proposes a dependency order... for the user to confirm or edit"; it does not say what happens on a cycle. Appending cyclic nodes alphabetically rather than refusing is this doc's choice to keep `detect()` always-succeeding; if a pilot workspace hits real cycles often, a different presentation (e.g., grouping the cyclic set visibly rather than flattening it into the tail of the list) may be worth revisiting.
- **Stale-link removal on an unconfirmed/removed service is an assumption**, not a PRD acceptance criterion (see Decisions, `commit()` step 6) — flagged above as needing its own test, but also worth confirming during build that no other feature (F7's "falls back to local... and warns" path) depends on a stale link surviving briefly for diagnostic purposes. Nothing in F2–F14 currently reads a link file for anything other than "does this resolve to a live workspace," so removal-on-exclusion should be safe, but this is the one place F1 goes slightly beyond the letter of the PRD.
- **No lock around `commit()`'s workspace-repo commit.** F2's workspace store isn't built yet in F1, so there is no cross-process lock protecting a concurrent `commit()` (e.g., two people running `/maestro:configure` against the same workspace at once). This is accepted as out of scope for a one-time, human-driven, interactive setup step — the same way a normal `git commit` race between two humans editing the same repo is a pre-existing, generally understood risk — but it is worth naming so F2/F5's later lock-and-short-lived-worktree pattern isn't mistakenly assumed to already cover this path too.
- **Nested or overlapping workspace directories remain explicitly unsupported**, matching the PRD's own Risk; `detect()`/`commit()` only ever look at the one `workspaceRoot` the caller passes and never scan upward or sideways for another `*-workspace` directory, so two configured workspaces whose `services/` trees happen to overlap will each independently (and inconsistently) believe they own the overlapping service — this architecture does nothing to detect or prevent that, consistent with treating it as unsupported until a real case appears.

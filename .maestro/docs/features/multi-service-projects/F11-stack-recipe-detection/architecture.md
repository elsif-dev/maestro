# Architecture: Stack recipe detection
**Status:** Draft
**Feature:** F11 Stack recipe detection (#497)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@10796ba
**User-visible:** yes — during `/maestro:configure` against a workspace, a human confirms, edits or skips each service's detected stack recipe (start/stop/health/ports/width/RSS) via `AskUserQuestion` before anything is written, the same interactive-confirm convention F1's architecture already establishes for order and docs home.

Sign-off will exercise the plugin skill (not a web UI) against a throwaway workspace, extending F1's sign-off setup:
- **Seed data:** `makeWorkspaceFixture()` (`test/helpers/workspace-fixture.ts`), extended per Risks/fixture-additions below with: a `healthcheck:` block on `api`'s `docker-compose.yml`; a `stop` script added to `api`'s `package.json`; a `Makefile` with `start`/`stop`/`health` targets for `worker` (which today has only a `Procfile`); and a small `services:` port map added to `api`'s own `.maestro/config.yml` so the config-only ports source has something to union against compose's ports. `shared` keeps no recipe-bearing file at all, to exercise the "no proposal" case.
- **Accounts:** none — no container runtime or process is ever started by this feature; detection is a filesystem read.
- **Flags:** none.
- **Services:** none started. F11 only proposes and persists a recipe; F12 is what runs it. Sign-off never needs Docker, a real Procfile process manager, or `make` to actually execute anything — `detectStackRecipe` only reads the files, and `stackRunning`'s health check is exercised with a fake `exec`, never a real command.
- **Stubs and reset:** no stubs needed beyond the fake `exec` used for `stackRunning` scenarios below. Reset by discarding the temp workspace directory after each pass, as F1 already does.
- **Setup command:** none beyond the extended fixture; point `/maestro:configure` at the workspace root as F1's sign-off already does.
- **Scenarios to reach:** (1) `api` detect proposes a recipe unioned from `docker-compose.yml` (start/stop/health/ports) and its own `.maestro/config.yml` ports block — confirm the proposal shows ports from both sources, deduplicated; (2) `web` detect proposes a recipe unioned from its `Procfile` (start) and `package.json` scripts (any `stop`/`health` script present) — confirm fields came from two different sources per the UX's reason/provenance text; (3) `worker` detect proposes a recipe from its new `Makefile` (`start`/`stop`/`health` targets) plus its existing `Procfile`, demonstrating Procfile-vs-Makefile precedence; (4) the user skips `web`'s proposed recipe at confirm time and `workspace_commit` writes `web` as a plain string entry, not an object; (5) re-running detect after a prior commit that confirmed `api`'s recipe shows `api`'s entry as "already confirmed," and committing again without editing it leaves that entry's recipe byte-for-byte unchanged; (6) `shared` (no compose/Procfile/scripts/Makefile and no `.maestro/config.yml`) gets no recipe proposal at all, and detect still succeeds for the rest of the workspace.

## Decisions

### Module placement: `src/multirepo/recipe.ts` for detection, `src/multirepo/health.ts` for the running contract
Two new files alongside F1's `detect.ts`/`clone.ts`/`commit.ts`/`link.ts`/`gitignore.ts`/`schema.ts`, each one concern:
- `src/multirepo/recipe.ts` holds one parser per source (`parseCompose`, `parseProcfile`, `parsePackageJsonScripts`, `parseMakefile`, `parseConfigPorts`), each a plain synchronous `fs`/`yaml` read with no `env` and no network, plus a pure `mergeRecipeSources(sources: RecipeSource[]): StackRecipeProposal | undefined` that combines them, plus the composing entry point `detectStackRecipe(serviceDir: string): StackRecipeProposal | undefined` that calls every parser and merges. This mirrors `detect.ts`'s own `detectServices` / `inferEdges` / `order` / `detect()` composition exactly.
- `src/multirepo/health.ts` holds the F12-facing `stackRunning()` contract (see its own decision below) — kept separate from `recipe.ts` because it is about a *running* stack, not about *detecting* one, and F12 (not F11) is its only caller.

Rejected: a single `detectStackRecipe()` function that reads every file and merges inline, with no separable parse/merge split. That would make the precedence and union rules (next decision) untestable without real files on disk for every combination; splitting "parse one source" from "merge already-parsed sources" gives `mergeRecipeSources` a pure, fixture-free unit-test seam, the same way `order()` in F1 is unit-tested directly against hand-built `DependencyEdge[]` without ever touching a filesystem.

Rejected also: giving every parser an injected `readFile`-style reader interface purely for "determinism." Each parser is already a single synchronous `fs.readFileSync`/`existsSync` call with no `process.env`, no clock, and no randomness — exactly as deterministic as `detectServices`/`inferEdges` in F1, which take no injected reader either. Determinism here doesn't come from injection; it comes from doing nothing but a plain file read. What actually needs to be testable in isolation — the precedence/union *logic* — gets that seam from `mergeRecipeSources` being a separate pure function over already-parsed values, not from wrapping `fs` itself.

### Precedence and union merge: each field keeps its highest-precedence source; ports union across all sources
Each parser returns zero or more `RecipeSource` entries, each `{ kind, file, start?, stop?, health?, ports?: number[] }` (only the fields that source's file actually defines are present). `mergeRecipeSources` walks sources in PRD-declared precedence order — compose, Procfile, package.json/Makefile scripts, `.maestro/config.yml`'s `services:` block — and for `start`/`stop`/`health` takes the **first** source in that order that defines the field, leaving it untouched once set (a later, lower-precedence source never overrides an already-filled field). `ports` is the one field that **unions**: every source's `ports` values are concatenated, deduplicated, and sorted ascending, because the PRD's own `.maestro/config.yml` `services:` block (`src/config/schema.ts:61,322`) is ports-only by construction — it can never win a `start`/`stop`/`health` slot, but it can still usefully add a port compose or a Procfile didn't declare (or confirm one they already did). `StackRecipeProposal.sources` records, per contributing file, which fields it actually supplied — e.g. `{ kind: "compose", file: "docker-compose.yml", fields: ["start", "stop", "health", "ports"] }` alongside `{ kind: "config", file: ".maestro/config.yml", fields: ["ports"] }` — the same per-entry provenance convention F1's `DependencyEdge.reason` already established, so the skill's confirm step can show the user exactly which file is responsible for which part of the proposal (`web` showing `start` from `Procfile` and `health` from `package.json`'s `health` script, say). `detectStackRecipe` returns `undefined` only when **no** source contributed anything at all (no `start` candidate found anywhere) — a service with only a config.yml ports block and nothing else gets a recipe with `ports` set but no `start`, which the skill must flag as incomplete and the user must either fill in by hand or skip; `commit()` does not require `start` to be non-empty, since the PRD always treats a proposal as something "for the user to confirm or edit," including by hand-filling a gap no source covered.

Rejected: "first source wins entirely," where finding any usable source (say, a `Procfile`) stops the search and lower-precedence sources (its own `package.json` scripts, or `config.yml`'s ports) are never consulted at all. That is the literal opposite of the user's chosen "Union entries" approach, and would silently lose real signal the PRD explicitly says setup should draw from "whichever of those sources it finds" (plural) — e.g. `web`'s `Procfile` has no stop/health concept at all, so a `package.json` `stop` script sitting right next to it would never be surfaced under first-source-wins, even though nothing about picking `Procfile` for `start` conflicts with also picking a script for `stop`.

### Compose, Procfile, and scripts/Makefile parsing conventions
- **Compose** (`docker-compose.yml` or `compose.yml`, compose file wins over `compose.yml` if both exist, alphabetically first otherwise — an edge case not in the current fixture, flagged in Risks): `start` is `docker compose -f <file> up -d` (brings up every service the file declares, matching real `docker compose` semantics — not scoped to one named service, since nothing in the detected file tells us which of possibly several compose services corresponds to "this stack"); `stop` is `docker compose -f <file> down`; `ports` are the host-side values of every `ports:` mapping across every service in the file (`"3000:3000"` → `3000`); `health` is read from the first service in the file that declares a top-level `healthcheck.test` (array form `["CMD", ...args]` or `["CMD-SHELL", "<cmd>"]`), rendered as the joined args (dropping the leading `CMD`/`CMD-SHELL` marker) — absent entirely when no service declares one, which is the common case and is expected to leave `health` undefined rather than inventing one. `width` for a compose source is the number of services the file declares (one real OS-level process group per declared service, each counted as one core-equivalent).
- **Procfile**: each `name: command` line is a candidate. A line named exactly `stop` or `health` (case-insensitive) is taken directly as that field and excluded from `start` candidacy. Of the remaining lines, the **first by file order** is `start`; any further remaining lines are not merged into `start` (Procfile's actual multi-process-concurrency semantics — typically delegated to a process manager like `foreman` — are out of scope for a static proposal) but are named in `StackRecipeProposal.notes` (e.g. `"Procfile also defines 'worker'; only 'web' was used as start — edit if you need both"`) so the user sees the gap rather than data silently vanishing. `width` for a Procfile source is always `1` (one chosen start process).
- **package.json scripts / Makefile targets**: a script/target named exactly `start` → `start`; `stop` → `stop`; `health` or `healthcheck` → `health`. Rendered as `npm start` when the script name is literally `start` (matching the npm convention a human would type), `npm run <name>` for any other script name, or `make <name>` for a Makefile target. `width` for this source is always `1`.
- **`.maestro/config.yml`'s `services:` block**: every value in that name→port map becomes a `ports` entry (contributes no `start`/`stop`/`health`, by construction — it has no command fields at all). `width`/`rssBytes` are never read from this source.

Rejected: trying to infer `start` from a Makefile's default (first) target when no target is literally named `start`. Unlike `package.json` (where `start` is an established, load-bearing npm convention), a Makefile's first target is conventionally the build/default target, not necessarily "run the stack" — guessing wrong here would be worse than proposing nothing and letting the user fill `start` in by hand.

### Width/RSS default heuristic: deterministic sum over contributing sources, not profiling-based sizing
`mergeRecipeSources` computes `width` as the sum of each contributing source's own `width` (compose: service count; Procfile/scripts/Makefile: `1`) capped at a minimum of `1`, and `rssBytes` as `width * 512 * 1024 ** 2` (512 MiB per core-equivalent) — a fixed, documented constant chosen to match the existing `width: 1 ↔ 512 MiB` ratio already used for file-weight test commands in `src/lease/size.ts`'s `KIND_DEFAULTS.file`, reused here only as a familiar proportion, not by importing anything from `src/lease/` (recipe detection never depends on lease internals). Both values are returned as plain fields on the proposal for the user to confirm or edit, exactly as the PRD asks ("for the user to confirm or edit... along with the resource width/RSS the started stack is expected to need").

Rejected: calling `src/lease/size.ts`'s `sizeExplicit()` (the existing profiling-based sizer, keyed on `HistoryReader` samples from prior runs) to size a proposed recipe. That function is designed to size a command that has already run before and left lease-history samples; a freshly detected stack recipe has never been started once, so there is no history to read — `sizeExplicit` would always fall through to its own no-samples default (`KIND_DEFAULTS` or the flat `DEFAULT_LEASE_CPU_RATIO`/`DEFAULT_LEASE_RSS_BYTES`) regardless, making the call itself pure overhead and, more importantly, wiring `src/multirepo/` to `src/lease/` for no behavioral gain — the two modules should stay independent until F12 actually needs to size a *running* stack's lease request from F11's static default plus whatever history accumulates once it has actually run (F12's own concern, not F11's).

### `workspace.yml` service entries become `string | { path, recipe }`
`WorkspaceConfigSchema.services` changes from `z.array(z.string())` to `z.array(z.union([z.string(), z.object({ path: <existing path regex>, recipe: StackRecipeSchema })]))`. A plain string entry means "no confirmed recipe" (today's shape, unchanged); an object entry's `recipe` is only ever written when the user actually confirmed one at the skill's recipe-confirm step — a skipped service stays a plain string, never an object with an empty/placeholder recipe. `StackRecipeSchema` (new, in `src/multirepo/schema.ts`) is the *persisted* shape — `{ start: string, stop?: string, health?: string, ports: number[], width: number, rss_bytes: number }` — intentionally narrower than the *detection-time* `StackRecipeProposal` (`src/multirepo/recipe.ts`'s type), which additionally carries `sources`/`notes` that are detection provenance, not configuration, and have no reason to round-trip through `workspace.yml`. Two small helpers, `servicePathOf(entry): string` and `recipeOf(entry): StackRecipe | undefined`, are the only place code reads either shape — `readExistingConfig()` (`detect.ts:303-340`), `commit()` (`commit.ts:188-213`), and anything else touching `services[]` calls these rather than inlining a `typeof entry === "string"` check at every site. Old `workspace.yml` files (`services: string[]`) still parse unchanged, since a bare string is one arm of the new union exactly as it already was the whole type before.

Rejected: a parallel top-level `recipes: Record<string, StackRecipe>` map alongside `services: string[]`, keeping `services[]`'s shape untouched. That would let order/membership (`services[]`) and recipe (`recipes{}`) drift independently — a service removed from `services[]` on re-detect could leave an orphaned entry in `recipes{}` unless every removal path remembers to clean up a second collection, and every consumer of `services[]` (the re-detect diff, `commit()`'s include filter, F7's future per-service port lookups) would need a second parallel lookup to answer "does this service have a recipe." Carrying `recipe` directly on the same entry that already carries `path`/order keeps one array as the single source of truth for both facts, the same way `WorkspacePlan.services[]` entries already carry `path` and `include` together rather than as two separate arrays.

### `detect()`/`WorkspacePlan`/`commit()` carry recipes alongside path and inclusion
- `DetectedService` (`src/multirepo/types.ts`) gains two optional fields: `proposedRecipe?: StackRecipeProposal` (this run's fresh `detectStackRecipe()` result for that service's directory, `undefined` when no source contributed anything) and `confirmedRecipe?: StackRecipe` (present only on re-detect, carried straight over from the matching `workspace.yml` entry via `recipeOf()` — never recomputed from a fresh scan, so a previously confirmed recipe is never silently replaced by a new proposal the user didn't ask for). This mirrors how `order`/`docsHome`/`stackIdleTimeout`/`controllerCap` are already carried over unchanged on re-detect in F1's `detect()`, extended to one more per-service field.
- `WorkspacePlan.services[]` entries gain an optional `recipe?: StackRecipe` (the user's final decision after the skill's confirm/edit/skip step — copied from `confirmedRecipe` unchanged, or from `proposedRecipe` edited down to the persisted shape, or omitted if skipped or cleared).
- `commit()`'s existing per-service `include`/`configured` filter (`commit.ts:188-213`) is extended so that an included, configured entry with a plan `recipe` is written as `{ path, recipe }`; an included, configured entry with no plan `recipe` is written as the bare path string, exactly as today. An excluded or unconfigured entry never gets a recipe written, matching the existing rule that it gets no link file either.

Rejected: letting `commit()` itself re-run `detectStackRecipe()` to "double check" a plan's recipe before writing it. `commit()`'s whole contract in F1 is "validate, then write the user's confirmed plan" — it never re-derives content the skill already asked the user to confirm (order, docs home); re-detecting a recipe at commit time would reintroduce exactly the risk the confirm step exists to prevent, silently substituting a fresher-but-unconfirmed proposal for what the user actually approved.

### MCP/CLI/skill surface: recipes travel inside `workspace_detect`'s existing result, not a second round trip
`workspace_detect`'s `DetectResult` already includes `services: DetectedService[]`; adding `proposedRecipe`/`confirmedRecipe` there needs no new MCP tool or CLI subcommand — `detectStackRecipe()` is exactly as cheap as `inferEdges()` (one more per-service filesystem scan, no git, no network), so folding it into the one `detect()` call the skill already makes keeps "detect once, confirm everything, commit once" intact rather than adding a second detect-like round trip the skill would have to sequence against the first. `workspace_commit`'s `WorkspacePlanSchema` gains the optional per-entry `recipe: StackRecipeSchema.optional()` field; no other tool signature changes. The CLI's plain-text `maestro workspace detect` renderer gains one line per service with a proposal or a confirmed recipe (`api: recipe proposed (start, stop, health, ports 3000) — sources: docker-compose.yml, .maestro/config.yml`); `--json` needs no change beyond the new `DetectResult`/`DetectedService` fields already being part of the same JSON shape.

`plugin/skills/configure/SKILL.md`'s workspace section gains one new numbered step, placed after step 4 ("Unconfigured services") and before step 5 ("Add services," renumbered to 6; "Commit" renumbered to 7) — recipe confirmation only makes sense once membership (`include`) is settled, since a service the user is about to exclude shouldn't be asked about its stack at all. For each service that is `include: true` in the plan-so-far: if it has a `confirmedRecipe`, show it and ask keep-as-is or edit (surfacing that it was carried over from before, matching the order/docs-home carry-over language already used for re-detect); else if it has a `proposedRecipe`, print its fields, `sources` provenance per field, and any `notes`, then ask confirm, edit, or skip via `AskUserQuestion` (recommended option: confirm, first); else (no proposal at all) say so and move on without asking anything. The assembled `WorkspacePlan` entry's `recipe` is whatever the user ended up confirming (or `undefined` if skipped/cleared/no-proposal).

Rejected: a standalone `workspace_propose_recipe` tool the skill calls once per service, separately from `workspace_detect`. That would multiply round trips linearly with service count for data `detect()` can already compute in one pass, and would force the skill to reconcile two separately-timed views of "what's currently in `services/`" (one from `workspace_detect`, one from N later `workspace_propose_recipe` calls) if anything changed between them — a problem F1 deliberately avoided by returning everything `detect()` can cheaply compute in one `DetectResult`.

### Health contract for F12: `stackRunning()` — only a passing health command yields `"running"`, never inferred from start
`src/multirepo/health.ts` exports:
```ts
export type HealthCheckExec = (command: string, cwd: string) => { ok: boolean };
export function stackRunning(recipe: StackRecipe, serviceDir: string, exec: HealthCheckExec): "running" | "not-running" | "unknown";
```
`stackRunning` is a pure function: when `recipe.health` is `undefined`, it returns `"unknown"` immediately, without calling `exec` at all — there is no code path by which a missing health command can produce `"running"`, directly implementing the PRD's F11 bullet ("the health check — not merely the start command having been run — is what gates a 'running' answer") and its F12 bullet ("readiness is determined by the recipe's health-check command, not by the start command merely having returned"). When `recipe.health` is defined, it calls `exec(recipe.health, serviceDir)` exactly once and maps `{ ok: true }` → `"running"`, `{ ok: false }` → `"not-running"`. `"unknown"` is kept distinct from `"not-running"` (rather than collapsing both to "not running") so F12's supervisor can choose its own policy for a health-less recipe — e.g. treat `"unknown"` as "assume not ready yet, keep waiting after start" for a fresh stack, versus treating a real `"not-running"` as a reason to retry or report — without F11 making that policy choice on F12's behalf. F11 defines only this type and pure predicate; F12 owns the supervisor that decides when to call it, how often, and what to do with each outcome (polling cadence, timeout, idle-stop interaction) — none of which is specified here.

Rejected: having `detectStackRecipe`/`StackRecipeProposal` itself carry a `running: boolean` guess based on whether a process matching the start command appears to be alive (e.g. checking for a listening port). That conflates "is a process running" with "is the stack healthy," which is precisely the distinction the PRD draws out as a named risk elsewhere in this feature set, and would require process/port introspection at detection time — something `src/multirepo/recipe.ts` has no reason to do, since nothing is ever started during detection.

## Reuse

- `src/worktree/worktree.ts`'s nothing new is needed here — `detectStackRecipe` never shells out to git, matching F1's `detect()`/`detectServices()`/`inferEdges()`, which also make no git calls.
- `yaml`'s existing `parse()` (already a runtime dependency, already used by `detect.ts`'s `readExistingConfig()` and by `commit.ts`'s `stringify()`) is reused for both compose-file parsing and `.maestro/config.yml`'s raw `services:` block read — no new YAML library, matching F1's "no new dependency" constraint.
- `readExistingConfig()`'s own "read a YAML file defensively, fall back to `undefined` on any parse surprise" pattern (`detect.ts:303-340`) is the template for `parseConfigPorts()` reading a service's own `.maestro/config.yml` — this feature reads that file's raw `services:` field the same defensive way, never importing `src/config/schema.ts`'s `WorkspaceConfigSchema`-sibling, the real `ConfigSchema`, or `loadConfig()` itself (which would require the service to already be a fully valid Maestro config, more than F11 needs just to read one map of ports).
- `WorkspaceConfigSchema`'s existing zod style (`src/multirepo/schema.ts`) is extended, not replaced, for `StackRecipeSchema` and the new `services[]` union.
- `test/helpers/workspace-fixture.ts`'s `makeWorkspaceFixture()` is extended (see Risks/fixture additions), not replaced — F11 adds no second fixture, following F1's own "F1 adds no second fixture" reuse note for the same helper.
- **None exist for:** compose-file parsing, Procfile parsing, Makefile-target parsing, or a health-check predicate — none of this is in the codebase today; `src/multirepo/recipe.ts` and `src/multirepo/health.ts` are both net new, same as F1's `gitignore.ts` was the first `.gitignore`-editing code in the repo.

## Interfaces

```ts
// src/multirepo/recipe.ts — pure core, fs + yaml only, no env, no git
export type RecipeSourceKind = "compose" | "procfile" | "package-json" | "makefile" | "config";
export type RecipeSource = {
  kind: RecipeSourceKind;
  file: string; // relative to the service directory
  start?: string;
  stop?: string;
  health?: string;
  ports?: number[];
};
export type StackRecipeProposal = {
  start?: string; // absent only when no source contributed one; the skill must flag this as incomplete
  stop?: string;
  health?: string;
  ports: number[]; // union, deduplicated, ascending
  width: number;   // sum of contributing sources' width, minimum 1
  rssBytes: number; // width * 512 MiB
  sources: { kind: RecipeSourceKind; file: string; fields: ("start" | "stop" | "health" | "ports")[] }[];
  notes: string[]; // non-fatal caveats, e.g. an unused extra Procfile process
};

export function parseCompose(serviceDir: string): RecipeSource | undefined;
export function parseProcfile(serviceDir: string): { source: RecipeSource; notes: string[] } | undefined;
export function parsePackageJsonScripts(serviceDir: string): RecipeSource | undefined;
export function parseMakefile(serviceDir: string): RecipeSource | undefined;
export function parseConfigPorts(serviceDir: string): RecipeSource | undefined; // .maestro/config.yml services: block, ports only

export function mergeRecipeSources(sources: RecipeSource[], notes?: string[]): StackRecipeProposal | undefined; // undefined iff no source contributed anything
export function detectStackRecipe(serviceDir: string): StackRecipeProposal | undefined; // composes every parse* (in PRD precedence order) + mergeRecipeSources

// src/multirepo/health.ts — pure core, the F12-facing running contract
export type HealthCheckExec = (command: string, cwd: string) => { ok: boolean };
export function stackRunning(recipe: StackRecipe, serviceDir: string, exec: HealthCheckExec): "running" | "not-running" | "unknown";

// src/multirepo/schema.ts — additions
export const StackRecipeSchema = z.object({
  start: z.string(),
  stop: z.string().optional(),
  health: z.string().optional(),
  ports: z.array(PortNumber).default([]), // PortNumber: same 1-65535 integer constraint as src/config/schema.ts's own port field
  width: z.number().int().positive(),
  rss_bytes: z.number().int().positive(),
});
export type StackRecipe = z.infer<typeof StackRecipeSchema>;
const WorkspaceServiceEntrySchema = z.union([
  z.string(), // bare path, no confirmed recipe
  z.object({ path: servicePathSchema, recipe: StackRecipeSchema }),
]);
export const WorkspaceConfigSchema = z.object({
  services: z.array(WorkspaceServiceEntrySchema), // was z.array(z.string())
  docs_home: z.string(),
  stack_idle_timeout: z.number().int().positive().optional(),
  controller_cap: z.number().int().positive().default(5),
});
export function servicePathOf(entry: z.infer<typeof WorkspaceServiceEntrySchema>): string;
export function recipeOf(entry: z.infer<typeof WorkspaceServiceEntrySchema>): StackRecipe | undefined;

// src/multirepo/types.ts — additions
export type DetectedService = {
  path: string;
  configured: boolean;
  proposedRecipe?: StackRecipeProposal; // this run's fresh detectStackRecipe() result; absent iff no source contributed anything
  confirmedRecipe?: StackRecipe;        // carried over unchanged from an existing workspace.yml entry for this path; re-detect only
};
export type WorkspacePlan = {
  services: { path: string; include: boolean; recipe?: StackRecipe }[];
  docsHome: string;
  stackIdleTimeout?: number;
  controllerCap?: number;
};
```

CLI (`src/cli/main.ts`): no new subcommand. `maestro workspace detect`'s plain-text renderer gains one line per service with `proposedRecipe`/`confirmedRecipe`; `--json` needs no change beyond the new `DetectResult`/`DetectedService` fields. `maestro workspace commit --plan FILE` accepts a `recipe` field on any `services[]` entry in the plan JSON, validated by the already-updated `WorkspacePlanSchema`.

MCP (`src/mcp/tools.ts`): `workspace_detect` and `workspace_commit`'s existing `inputSchema`/return types change only via the updated `DetectResult`/`WorkspacePlanSchema` shapes above; no new tool is registered.

Plugin skill (`plugin/skills/configure/SKILL.md`): the workspace section's numbered steps become 1 Detect, 2 Order, 3 Docs home, 4 Unconfigured services, **5 Stack recipe (new)**, 6 Add services, 7 Commit — described in the dedicated decision above.

## Data flow

1. `workspace_detect` (or `maestro workspace detect`) calls `detect()`, which — in addition to its existing `detectServices`/`inferEdges`/`order`/re-detect-diff composition — now also calls `detectStackRecipe(join(workspaceRoot, service.path))` for every detected service and attaches the result as `proposedRecipe`; when an existing `workspace.yml` is present, it also attaches `confirmedRecipe` via `recipeOf()` for any service whose path matches an object-form entry there.
2. The skill's new step 5 walks each `include: true` service: shows `confirmedRecipe` (keep/edit) or `proposedRecipe` (confirm/edit/skip, with `sources`/`notes` for provenance) or nothing (no sources found), and records the user's decision as that entry's `recipe` in the `WorkspacePlan` being assembled.
3. `workspace_commit` calls `commit()`, which writes each plan entry as `{ path, recipe }` when `recipe` is present and the entry is included+configured, or as a bare path string otherwise — unchanged from F1 for every entry with no `recipe`.
4. Nothing downstream reads a confirmed recipe in this feature; F12's workspace stack supervisor is the eventual reader, via `recipeOf()` on a `workspace.yml` entry it loads independently, and via `stackRunning()` from `src/multirepo/health.ts` with its own real process-exec implementation of `HealthCheckExec`.

## Failure handling

- **No source contributes anything for a service:** `detectStackRecipe` returns `undefined`; that service's `proposedRecipe` is simply absent in `DetectResult`, and the skill's step 5 says so and moves on without asking a confirm/edit/skip question for it (there is nothing to confirm). This is not an error.
- **A source contributes `ports` but no `start`** (e.g. only `.maestro/config.yml`'s `services:` block exists, with no compose/Procfile/scripts/Makefile anywhere): `mergeRecipeSources` still returns a proposal (`ports` populated, `start` absent) rather than `undefined`, and the skill must flag this specific case as incomplete at confirm time — the user can fill in `start` by hand in the edit step, or skip the recipe entirely; `commit()` does not itself require `start` to be present on a plan entry's `recipe`; `StackRecipeSchema.start` being a required string only constrains what a plan can **commit**, not what `detectStackRecipe` can **propose** — a proposal lacking `start` simply cannot be committed as-is until the user supplies one.
- **A compose file's `healthcheck.test` is present but in an unrecognized form** (anything other than a `["CMD", ...]`/`["CMD-SHELL", ...]` array — e.g. a bare string, which some compose versions historically allowed): `parseCompose` leaves `health` undefined for that source rather than guessing at a malformed/unsupported shape; this degrades to the already-handled "no health command" case (`stackRunning` returns `"unknown"`), not a thrown error.
- **A Makefile or package.json's scripts/targets include `start`/`stop`/`health` under a different name or casing than exactly expected** (e.g. `Start`, `healthcheck` already handled as a `health` alias, but `stop-all` is not): the unmatched name is simply not treated as that field — no fuzzy matching is attempted, since a wrong guess here (treating `stop-all` as `stop` when it actually tears down a shared resource other services also use) is worse than proposing nothing and letting the user fill it in.
- **Re-detect finds a service whose path exists in `workspace.yml` as an object-form entry, but that entry's `recipe` fails `StackRecipeSchema` validation** (e.g. a hand-edited `workspace.yml`): `recipeOf()` returns `undefined` for that entry rather than throwing, the same defensive-parse convention `readExistingConfig()` already uses for a malformed `services: string[]` today — the service is treated as having no confirmed recipe (falls back to `proposedRecipe` only) rather than failing the whole `detect()` call over one bad entry.
- **`commit()` writes a plan entry's `recipe` that fails `StackRecipeSchema`** (a hand-built `WorkspacePlan` passed to the non-interactive CLI, bypassing the skill's confirm step): `WorkspacePlanSchema.parse(plan)` — already the first line of `commit()` — throws before any write, exactly as it already does for a malformed `services[].path` today; no new validation path is needed, since the schema addition is caught by the same existing `.parse()` call.

## Risks

- **Procfile and Makefile/package.json heuristics are unverified against real-world conventions** (carried from the PRD's own named F11 risk: "an unusual or multi-mode service may get a wrong or incomplete proposal"). The specific choices here — first-non-reserved-Procfile-line-wins for `start`, exact-name matching only for `stop`/`health`/`healthcheck` — are this architecture's concrete, testable behavior for that named risk, not a claim that they generalize past this PRD's fixture conventions; the confirm/edit/skip step is load-bearing, not a formality, exactly as the PRD risk already states.
- **Compose file ambiguity when both `docker-compose.yml` and `compose.yml` exist, or when a compose file declares multiple services with conflicting healthchecks.** This architecture picks `docker-compose.yml` first and the first-declared service's healthcheck, both arbitrary tie-breaks with no fixture currently exercising either case; a real workspace hitting this should be checked during build to see whether the arbitrary choice ever surprises a user, versus always being corrected trivially at confirm time.
- **The 512 MiB-per-core-equivalent RSS default is a guess, not a measurement.** Nothing about a freshly detected recipe's actual memory footprint is known until F12 actually starts it once; this default exists only so the user has *something* concrete to confirm or edit rather than an empty field, and should be expected to be wrong at least as often as any other static default would be — the PRD's "load-bearing confirm step" framing applies here as much as to the commands themselves.
- **Procfile's dropped-extra-process `notes` are advisory text only, not a structured follow-up.** A service whose Procfile defines three processes gets one used as `start` and two named in `notes`; nothing currently round-trips those two names back into a re-editable field the skill could offer as "add this to start too" — a human has to manually combine them if needed. Revisiting this with an actual multi-process `start` representation (e.g. joined with `&`) is a candidate follow-up if real workspaces hit this often, but is explicitly not attempted here given Procfile's own process-manager semantics are themselves non-trivial to replicate faithfully in one shell command.
- **Fixture additions (new in this doc, not yet built):** a `Makefile` for `worker`, a compose `healthcheck` for `api`, a `stop` script for `api`'s `package.json`, and a `services:` ports block for `api`'s `.maestro/config.yml`. None of these exist in `test/helpers/workspace-fixture.ts` today (confirmed by reading the file during this review: `api` currently has `docker-compose.yml` with no `healthcheck` and a `package.json` with only a `start` script; `web` has `Procfile` + `package.json` with `dev`/`start` scripts and no `stop`/`health`; `worker` has only a `Procfile`; `shared` has neither) — build must add them before F11's own tests (and this doc's sign-off scenarios) can exercise union-across-sources, precedence, and the health-command contract at all.

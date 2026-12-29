# Plan: Stack recipe detection

**Status:** Approved
**Feature:** F11 Stack recipe detection (#497)
**PRD:** .maestro/docs/prd/2026-12-16-multi-service-projects.md@10796ba
**Architecture:** .maestro/docs/features/multi-service-projects/F11-stack-recipe-detection/architecture.md@823bf0f
**UX:** .maestro/docs/features/multi-service-projects/F11-stack-recipe-detection/ux.md@068be01 (mockups/01–09)
**QA plan:** .maestro/docs/features/multi-service-projects/F11-stack-recipe-detection/qa-plan.md@b1e839f

## Global constraints

- Node `>=24.16`, ESM (`"type": "module"`). Erasable TypeScript only: no `enum`, no `namespace`, no parameter properties. Relative imports end in `.ts`. Runtime dependencies stay `yaml`, `zod`, and `@modelcontextprotocol/server`. No new dependency.
- This slice does not read `process.env`. Only `src/config` and `src/runner` may read it. Do not add a read under `src/multirepo/`, `src/cli/`, `src/mcp/`, or the sign-off script. `detectStackRecipe` and its parsers take a service directory and read files. `stackRunning` takes an injected `exec`. `commit()` keeps the `env` argument it already has.
- Work test first. Task 1 writes every automated scenario (S1–S13) as a failing test, and extends `makeWorkspaceFixture()` so those tests have the recipe sources to assert. Later tasks make those tests pass and must not weaken or delete an assertion Task 1 wrote. Tests fail for the right reason (missing module, missing export, or a wrong value), never a syntax error. Task 1 must run the suite below and read the failure before finishing.
- Do not edit `architecture.md`, `ux.md`, `qa-plan.md`, the mockups, or the PRD. The PRD's F11 Issue cell stays empty; recording #497 there is outside this slice.
- Reuse, do not reinvent: `yaml`'s `parse` / `stringify` (already used by `detect.ts` and `commit.ts`); `WorkspaceConfigSchema`'s zod style in `src/multirepo/schema.ts`; `readExistingConfig()`'s "bad YAML returns undefined, never throw" habit; `test/helpers/workspace-fixture.ts`'s `makeWorkspaceFixture` as the only workspace fixture. F11 adds no second fixture helper. Production `StackRecipe` / `StackRecipeProposal` types stay in `src/multirepo/`; the fixture's own `ServiceRecipe` descriptor stays a test-only description of planted files.
- No `src/multirepo/` module imports `src/lease/`, `src/config/schema.ts`, or `loadConfig()`. Copy the 1–65535 integer port constraint into `StackRecipeSchema` locally. Width/RSS uses the constant `512 * 1024 ** 2` bytes per width unit, written in `recipe.ts`, matching `KIND_DEFAULTS.file` in `src/lease/size.ts` as a proportion only.
- `RecipeSource` carries `width: number` even though architecture's interface snippet omitted it. The width decision needs the compose service count on the parsed source, and a port count is not a service count. `parseConfigPorts` sets `width: 0`. `mergeRecipeSources` sums `width` across the sources it was given, then applies a minimum of 1. Config contributes ports and no width. A `kind: "procfile"` source also carries `procfileNames?: { chosen: string; extras: string[] }`, which that snippet omitted too. `chosen` is the start candidate's process name. `extras` are the other start candidates in file order. `parseProcfile` writes the field. `mergeRecipeSources` reads it when compose or Makefile keeps `start`, because the `notes` argument is already rendered text and has no process names. Task 2 states which function renders each note.
- `StackRecipeSchema.start` refines architecture's `start: string`. It must be non-empty after trimming: `""` and a whitespace-only string fail. The check does not rewrite the stored value. `commit()` rejects a plan that carries one, before any write. `parseExistingServiceEntries` drops only that recipe and keeps the path. A hand-edited `start: ""` never becomes a `confirmedRecipe`, so the skill needs no new branch for it.
- Mockup sample numbers are illustrative where they disagree with the planted fixture and the width rule. `mockups/01` and `mockups/09` show `api` at width 2 / 1024 MiB and ports 8080, 9090. The fixture below plants compose ports 3000 and 4100, a config port 4200, and a `package.json` source whose commands lose to compose. Architecture sums that losing source, so `api` is width 3 and 1536 MiB. Tests and the CLI assert the fixture. Provenance is one line per file (Task 5), which replaces `mockups/09`'s two-line split of `api`'s fields. The worker fixture's Procfile note text is stated once, in Task 1. Task 2 owns the three templates that sentence comes from. Task 5 prints Task 1's sentence.
- **Assumption:** `web`'s `package.json` gains a `stop` script and no `health` script. `api` (compose) and `worker` (Makefile) both have health once the fixture lands, and `shared` has no proposal, so `web` is the included service whose proposal has no health check. That gives S14 two-file provenance (`Procfile` start, `package.json` stop) and gives S15 / `mockups/06` a real warning subject on `web`, which is the service qa-plan S15 names. Architecture's sign-off note that `web`'s `package.json` supplies `health` is covered by a temp-directory case in S2, not by the shared fixture. Override this assumption if sign-off should instead show `web` with health and some other service without it.
- Run tests with `npm run test:file -- <files>` (never bare `node --test`). Tests never start a container, never invoke Docker, `make`, npm scripts, or Procfile commands, and never call a model CLI. `stackRunning` tests pass a fake `exec`. Git use stays as in the existing `test/multirepo/*.test.ts` helpers. After the last wave, the full suite `npm run test:quiet` must pass once; the controller runs that under a CPU lease (`lease_acquire`) before the PR.
- `Tier: pool` means omit a tier override so configured routing balances runtimes. Tasks sharing a wave are independent and have disjoint `Files` lists. The controller reviews each diff with `git diff` and the `reviewer` role before commit. Every commit message this plan's tasks produce ends with these two lines, copied verbatim:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01AGSeFDjrSCgyhqAU2bpL7d
  ```

- S14–S16 are manual sign-off scenarios. No task edits `qa-plan.md`. Task 3 commits the setup script those scenarios run. The inline `node -e` in qa-plan was written when the fixture lacked recipe sources; re-running that snippet after Task 1 would append a second sidecar, a second ports block, and a second Makefile. Sign-off runs `node scripts/seed-f11-recipe-signoff.ts` instead. No accounts and no credentials file.

## Waves

Wave 1 is Task 1 alone: failing tests for S1–S13, plus the fixture extensions those tests read. Wave 2 is Task 2 and Task 3 in parallel: the pure recipe/health/schema core, and the sign-off seed script. They share no files and neither calls the other. Wave 3 is Task 4 alone: `detect.ts` and `commit.ts` both change how an existing `workspace.yml` is read and written, so they stay one task. Wave 4 is Task 5 alone: the CLI renderer and the MCP descriptions sit on top of `detect()` / `commit()`. Wave 5 is Task 6 and Task 7 in parallel: the configure skill and `docs/setup.md` describe the finished surface and edit different files.

### Task 1. Write failing S1–S13 tests and extend the workspace fixture

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/helpers/workspace-fixture.ts, test/helpers/workspace-fixture.test.ts, test/multirepo/recipe.test.ts, test/multirepo/health.test.ts, test/multirepo/schema.test.ts, test/multirepo/commit.test.ts, test/multirepo/detect.test.ts, test/cli/workspace.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13

Do not add or edit any file under `src/`. Create three new files: `test/multirepo/recipe.test.ts`, `test/multirepo/health.test.ts`, and `test/multirepo/schema.test.ts`. Extend `makeWorkspaceFixture()`, `ServiceRecipe`, and the existing fixture, commit, detect, and CLI suites in place: `test/helpers/workspace-fixture.ts`, `test/helpers/workspace-fixture.test.ts`, `test/multirepo/commit.test.ts`, `test/multirepo/detect.test.ts`, and `test/cli/workspace.test.ts`. Leave every existing assertion in those files intact.

Extend `makeWorkspaceFixture()` before `initAndCommit` on each service, and extend the `ServiceRecipe` descriptor plus `test/helpers/workspace-fixture.test.ts` so the new files are part of the planted contract. Keep `configured: ["api", "web"]` and `unconfigured: ["shared", "worker"]`. Keep the four service repos, `services/notes`, the billing remote, the dependency edges, and the port/collision branches. New files are committed inside the service repo's initial commit, so `git status --porcelain` stays empty.

Plant these sources:

- `services/api/docker-compose.yml` replaces the single-service file. Two services, in this order: `api` (`image: node:20`, port `"3000:3000"`, `healthcheck.test: ["CMD-SHELL", "true"]`) then `sidecar` (`image: busybox`, port `"4100:4100"`, `healthcheck.test: ["CMD", "false"]`).
- `services/api/compose.yml` is a decoy that detection must ignore: one service `decoy`, port `"3999:3999"`, `healthcheck.test: ["CMD", "decoy-health"]`.
- `services/api/package.json` `scripts` become `{ start: "node index.js", stop: "node scripts/stop.js" }`. Do not add `scripts/stop.js`; nothing executes it.
- `services/api/.maestro/config.yml` stays the existing `CONFIG` text plus a final `services:` map `fixture-extra: 4200`. `CONFIG` has no `services` key today.
- `services/web/package.json` `scripts` become `{ dev: "vite", start: "node server.js", stop: "node scripts/stop.js" }`. No `health` script (see the assumption above). Leave the Procfile as `web: npm start`.
- `services/worker/Makefile`, with tab-indented recipes, targets exactly `start`, `stop`, and `health`, each recipe `@true`. Leave the Procfile as `worker: node worker.js`.
- `services/shared` gains no recipe file. Its `package.json` stays name and version only.

`api`'s expected proposal, which S1–S4, S12, and S13 assert against:

- `start`: `docker compose -f docker-compose.yml up -d`
- `stop`: `docker compose -f docker-compose.yml down`
- `health`: `true` (first declared service that has a `CMD` / `CMD-SHELL` healthcheck; the marker is dropped; sidecar's `false` and the decoy's `decoy-health` are not selected)
- `ports`: `[3000, 4100, 4200]`
- `width`: `3` (compose service count 2, plus 1 for `package.json`; config width 0; `compose.yml` is not a second compose source)
- `rssBytes`: `1610612736` (3 × 512 MiB)
- `sources`: compose file `docker-compose.yml` fields `start`, `stop`, `health`, `ports`; `package.json` fields `[]` (its start and stop lose); config file `.maestro/config.yml` fields `ports`
- `notes`: `[]`

`web`: `start` `npm start` from `Procfile`; `stop` `npm run stop` from `package.json`; `health` absent; `ports` `[]`; `width` 2; `rssBytes` `1073741824`; notes `[]`. `worker`: `make start` / `make stop` / `make health`; `ports` `[]`; `width` 2; `rssBytes` `1073741824`; notes exactly `["Procfile also defines 'worker'; only Makefile's start target was used"]`; Procfile fields `[]`. `shared`: `detectStackRecipe` returns `undefined`.

Write the tests against architecture's interfaces (`parseCompose`, `parseMakefile`, `parseProcfile`, `parsePackageJsonScripts`, `parseConfigPorts`, `mergeRecipeSources`, `detectStackRecipe`, `parsePortsInput`, `parsePositiveIntInput`, `stackRunning`, `StackRecipeSchema`, `servicePathOf`, `recipeOf`, `parseExistingServiceEntries`, plus the `proposedRecipe` / `confirmedRecipe` / plan `recipe` fields):

- **`test/multirepo/recipe.test.ts`** (new file) — S1: each parser on the fixture returns the source above, and a missing file returns `undefined` (a temp dir with no recipe files; `shared` too). S1 also fails until the parser cases Task 2 specifies are true: a Makefile with only a `healthcheck` target yields health `make healthcheck`, and one with both `health` and `healthcheck` yields `make health`; a `package.json` with only a `healthcheck` script yields health `npm run healthcheck`, and one with both `health` and `healthcheck` yields `npm run health`; a compose `ports` list `"8080:80"`, `"127.0.0.1:3000:3000"`, and container-only `"80"` yields host ports `[3000, 8080]` and does not include `80`. S2: `mergeRecipeSources` on hand-built sources gives start to compose, stop to makefile, health to procfile, and unions ports in ascending order, when every lower source also defined the earlier fields. A second temp service whose `package.json` has `health` (`npm run health`) and whose Procfile has only `web: npm start` proves package scripts can supply health. The same S2 case covers a multi-process Procfile in both start-winner situations. The file is `web: npm start`, then `clock: node clock.js`, then `mail: node mail.js`. `parseProcfile` sets `procfileNames` to `{ chosen: "web", extras: ["clock", "mail"] }` and its `notes` are `Procfile also defines 'clock'; only 'web' was used as start` then `Procfile also defines 'mail'; only 'web' was used as start`. There is no note for `web`. `detectStackRecipe` on a temp dir whose only recipe file is that Procfile returns those same two notes. `mergeRecipeSources` of that procfile source plus a Makefile source that defines `start`, called with those two Procfile-wins notes as the `notes` argument, returns one note per candidate, in order `web`, `clock`, `mail`, each `Procfile also defines '<name>'; only Makefile's start target was used`, and the two "only 'web' was used" sentences are absent. The same call with a compose source that defines `start`, again passing those two notes, returns those three names with `Procfile also defines '<name>'; only the compose start command was used`, and the Procfile-wins sentences are absent. S3: on fixture `api`, `docker-compose.yml` wins over `compose.yml` (port 3999 and `decoy-health` absent; width's compose part is 2). A temp compose file whose first service has no healthcheck and whose second service has `test: ["CMD-SHELL", "second"]` yields health `second`. S4: fixture `api` width 3 / `rssBytes` 1610612736 even though `package.json` won no field; fixture `worker` width 2 even though the Procfile won no field; a temp dir with only a config ports source has width 1 and `rssBytes` `536870912`. S5: `shared` and a temp dir with no recipe files return `undefined`. A temp dir whose only source is `.maestro/config.yml` `services: { only: 4200 }` returns a proposal with `ports: [4200]`, `start` absent, width 1. S6: `parsePortsInput("8080, 9090")` returns `[8080, 9090]`; `parsePortsInput("8080, 70000")` returns `{ ok: false, error: "Invalid port 70000: ports must be whole numbers from 1 through 65535." }`; `0`, `65536`, and `8080.5` fail the same way, naming the bad value. `parsePositiveIntInput("two", "width")` returns `{ ok: false, error: "Invalid width “two”: enter a positive whole number." }` using the curly quotes U+201C and U+201D. `0`, `-1`, and `1.5` fail, and the `label` argument is the word inside the message (`parsePositiveIntInput("nope", "expected RSS")` names `expected RSS`). `"3"` returns `{ ok: true, value: 3 }`. A test-local draft `{ ports: [8080, 9090], width: 2, rssMiB: 1024 }` stays unchanged when ports fail, then accepts a later valid port list while `width` and `rssMiB` stay. S12: two `detectStackRecipe` calls on fixture `api` deep-equal. A temp compose healthcheck of `["CMD", "touch", "ran-health"]` yields `health === "touch ran-health"`, and no `ran-health` file exists in that temp service directory after detection. No test spawns Docker, make, or npm.
- **`test/multirepo/health.test.ts`** (new file) — S11: a recipe with `health: "true"` and a fake exec that records its arguments returns `"running"` on `{ ok: true }` and `"not-running"` on `{ ok: false }`, and the fake was called once as `( "true", serviceDir )`. A recipe with `health` omitted returns `"unknown"` and the fake throws if called, so a call fails the test.
- **`test/multirepo/schema.test.ts`** (new file) — S10: a YAML document `services: ["services/api", "services/web"]` plus required `docs_home: docs/` parses with `WorkspaceConfigSchema`, `servicePathOf` returns each string, and `recipeOf` returns `undefined`. Also assert the object arm, because the union has to exist for the string arm to stay the legacy shape. That document is `services: [{ path: "services/api", recipe: { start: "npm start", ports: [3000], width: 1, rss_bytes: 536870912 } }]` plus `docs_home: docs/`. It parses with `WorkspaceConfigSchema`, `servicePathOf` returns `services/api`, and `recipeOf` returns that recipe. `controller_cap` may be omitted; the schema defaults it. S9, calling `parseExistingServiceEntries` directly (the same two outcomes the re-detect scenario already requires of a hand-edited `services` list): `["services/api", 5]` returns `undefined`; an object whose `path` is `services/api` and whose `recipe.width` is `0` returns that path and omits it from `confirmedRecipes`; an object whose `path` is `services/api`, whose `recipe.start` is `""`, and whose other recipe fields are valid, returns that path and omits it from `confirmedRecipes`; a whitespace-only `start` is omitted the same way; a mix of the string `services/web` and a valid `{ path: "services/api", recipe }` returns both paths, in order, with `confirmedRecipes` set only for `services/api`.
- **`test/multirepo/commit.test.ts`** — S7: `commit()` a plan whose `services/api` entry is `include: true` and carries a `recipe` of `{ start: "npm start", stop: "npm run stop", health: "true", ports: [3000, 4200], width: 2, rss_bytes: 1073741824 }`, with `services/web` included and no `recipe`. Parsed `workspace.yml` has an object for `api` with those fields (`rss_bytes`, not `rssBytes`) and a plain string `services/web`. `WorkspaceConfigSchema.parse` accepts the file. A second case passes `width: 0` inside `recipe` and asserts `commit()` throws and does not create `.maestro/workspace.yml`. A third case passes `start: ""`, and a whitespace-only `start`, and asserts the same throw before any write. Use the file's existing `env()` helper. S8: commit `api` with a recipe, then commit again with `include: true` and no `recipe`; the parsed entry is the string `services/api`. A first commit of `web` with no `recipe` is already that plain string. `worker` included with a `recipe` stays out of `services` because it has no `.maestro/config.yml`, matching today's include-and-configured filter.
- **`test/multirepo/detect.test.ts`** — S9: write `.maestro/workspace.yml` with an object entry for `services/api` whose `recipe.start` is `keep-me` and whose other recipe fields are valid, plus string entries for the other services. Append a new port to `api/docker-compose.yml`. `detect()` leaves the file's bytes unchanged, sets `confirmedRecipe.start` to `keep-me` on `services/api`, and sets `proposedRecipe` to a different proposal that includes the new port. A second document mixes a valid string `services/web` with an object whose `path` is `services/api` and whose `recipe.width` is `0`. Both entries pass `parseExistingServiceEntries`'s level-1 shape check. `detect()` does not throw, `services/web` is in `diff.unchanged`, and `services/api` stays in the carried path list with no `confirmedRecipe`. A non-string entry such as `5` is the other case: the existing test at `detect.test.ts:539-550` already requires the whole `services` field to be absent, and this task must not replace that assertion.
- **`test/cli/workspace.test.ts`** — S13: `maestro workspace detect` plain output contains, under the existing service lines, `recipe proposed: start, stop, health; ports 3000, 4100, 4200; width 3; RSS 1536 MiB` for `api`, then one provenance line per file that won a field: `start, stop, health and ports from docker-compose.yml` and `ports from .maestro/config.yml` (no combined ports line, and no second line that splits `health` off `start`/`stop` the way `mockups/09` does); `recipe proposed: start, stop; no ports; width 2; RSS 1024 MiB` for `web`; `start from Procfile`; `stop from package.json`; the worker proposed line, the provenance line `start, stop and health from Makefile`, and `note:` plus the worker Procfile note from the fixture contract above; and `recipe: none (no supported source found)` for `shared`. `--json` parses to `proposedRecipe` objects with `rssBytes` in bytes (1536 MiB as `1610612736` for `api`) and `sources` / `notes`. After the S9-style confirmed `workspace.yml`, plain output for `api` contains `recipe: already confirmed in workspace.yml`, JSON includes `confirmedRecipe.start === "keep-me"` and a differing `proposedRecipe`, and the process exits 0 without reading stdin. Child recipe lines must not contain `services/api` (or the other service paths); `lineFor` in the existing S17 test must keep matching the service line.

Run `npm run test:file -- test/helpers/workspace-fixture.test.ts test/multirepo/recipe.test.ts test/multirepo/health.test.ts test/multirepo/schema.test.ts test/multirepo/commit.test.ts test/multirepo/detect.test.ts test/cli/workspace.test.ts` and read it. Expected green: `workspace-fixture.test.ts`, and every pre-existing test in `commit.test.ts`, `detect.test.ts`, and `workspace.test.ts`. Expected red: `recipe.test.ts` and `health.test.ts` fail to load (`ERR_MODULE_NOT_FOUND`); `schema.test.ts` fails to load on the missing `servicePathOf` and `parseExistingServiceEntries` exports; the new S7, S8, S9, and S13 tests fail on assertions. Do not run `npm run typecheck` to green in this task; the new imports are supposed to be unresolved. Do not write any file outside the eight listed above.

### Task 2. Recipe core, health predicate, and the workspace schema union

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/multirepo/recipe.ts, src/multirepo/health.ts, src/multirepo/schema.ts, src/multirepo/types.ts
**Covers:** S1, S2, S3, S4, S5, S6, S10, S11, S12

Implement architecture's parse, merge, validation, and `stackRunning` decisions. `src/multirepo/types.ts` uses `import type` for `StackRecipeProposal` (from `./recipe.ts`) and `StackRecipe` (from `./schema.ts`) so those links erase and do not cycle at runtime. `recipe.ts` does not import `schema.ts` or `types.ts`.

- `RecipeSource` is `{ kind, file, start?, stop?, health?, ports?, width, procfileNames? }` with `file` relative to the service directory. `width` is the compose service count, `1` for Makefile / Procfile / package.json, and `0` for config. `procfileNames` is present only for `kind: "procfile"`.
- Precedence for `start` / `stop` / `health` is compose, makefile, procfile, package-json, config. The first source that defines a field keeps it. `ports` unions, dedupes, and sorts ascending across every source. `sources` lists every contributing source in that precedence order. `fields` lists only the fields that source won, or `[]` when it contributed and lost every command. `procfileNames` is not copied onto `proposal.sources`. Proposal `notes` are only the Procfile sentences from the split below.
- `parseCompose` reads `docker-compose.yml` when it exists, otherwise `compose.yml`. `start` / `stop` use `docker compose -f <that filename> up -d` and `down`. Host ports come from each `ports:` entry: `"8080:80"` contributes `8080` (the same host:container rule as the fixture's `"3000:3000"`); `"127.0.0.1:3000:3000"` contributes `3000`; a container-only entry such as `"80"` or `"80/tcp"` contributes no host port. Health is the first service, in file order, whose `healthcheck.test` is a `["CMD", ...]` or `["CMD-SHELL", ...]` array, joined after dropping the marker. Any other `healthcheck.test` shape leaves that service's health unset. A YAML or shape failure returns `undefined`.
- `parseMakefile` maps exact targets `start`, `stop`, `health`, and `healthcheck`. `healthcheck` fills `health` only when `health` is absent, and the command is `make healthcheck`. Other targets are `make <target>`. No `start` / `stop` / `health` / `healthcheck` target returns `undefined`.
- `parseProcfile` returns `{ source, notes }`, architecture's signature. A name `stop`, `health`, or `healthcheck` (case-insensitive) fills that field, is not a start candidate, and gets no note. The first remaining line in file order is `start` (the command after the first colon). Its process name is `procfileNames.chosen`. Every other remaining line's process name is appended to `procfileNames.extras` in file order. `parseProcfile` renders notes only for the case where this Procfile keeps `start`: one note per extra, and none for `chosen`, each `Procfile also defines '<extra>'; only '<chosen>' was used as start`. It does not render the superseded wording below. When the file has no start candidate (only `stop`, `health`, and `healthcheck` lines), `procfileNames` is absent, `notes` is `[]`, and nothing renders a Procfile note for it. Width stays 1 either way.
- `parsePackageJsonScripts` maps exact `start`, `stop`, `health`, and `healthcheck`. `start` renders as `npm start`. Any other name renders as `npm run <name>`. `healthcheck` fills `health` only when `health` is absent. No mapped script returns `undefined`.
- `parseConfigPorts` reads `.maestro/config.yml` defensively and collects numeric `services:` values in 1–65535. It sets no command fields and `width: 0`.
- `mergeRecipeSources(sources, notes?)` keeps architecture's signature. `detectStackRecipe` passes each parser's source in precedence order and passes `parseProcfile`'s `notes`, or `[]` when there is no Procfile, as that argument. When the procfile source keeps `start`, the proposal's `notes` are exactly that argument, so the extra-line sentences are not rendered again. When compose or Makefile keeps `start` and `procfileNames` is present, `mergeRecipeSources` drops that argument, because those sentences claim `chosen` was used, and renders one note per candidate from `procfileNames`, `chosen` then each extra. When `procfileNames` is absent, it renders no Procfile notes. A Makefile winner uses `Procfile also defines '<name>'; only Makefile's start target was used`. A compose winner uses `Procfile also defines '<name>'; only the compose start command was used`. Package.json ranks below Procfile, so it never takes `start` from a Procfile and has no third wording. The worker fixture is the Makefile form with `chosen` `worker` and no extras, which is the one sentence Task 1 quotes. `mergeRecipeSources` returns `undefined` when `sources` is empty. A ports-only source still returns a proposal with `start` absent and width at least 1.
- `parsePortsInput` and `parsePositiveIntInput` return the result objects from Task 1, including the curly-quote width/RSS message. They do not throw.
- `stackRunning` returns `"unknown"` when `recipe.health` is absent, without calling `exec`. Otherwise it calls `exec(recipe.health, serviceDir)` once and maps `ok: true` to `"running"` and `ok: false` to `"not-running"`.
- `StackRecipeSchema` is `{ start: non-empty string after trimming, stop?: string, health?: string, ports: z.array(port).default([]), width: positive int, rss_bytes: positive int }` with `port` an integer 1–65535. `""` and a whitespace-only `start` fail. A `start` that still has characters after trimming is stored unchanged, spaces included. `WorkspaceConfigSchema.services` becomes `z.array(z.union([z.string(), z.object({ path: servicePathSchema, recipe: StackRecipeSchema })]))`. Export `servicePathOf` and `recipeOf`. `recipeOf` uses `safeParse` and returns `undefined` when the recipe fails. `servicePathOf` and `recipeOf` are for entries that have already passed the gate below. `WorkspacePlanSchema` service entries gain `recipe: StackRecipeSchema.optional()`. `DetectedService` gains optional `proposedRecipe` and `confirmedRecipe`. `WorkspacePlan.services` entries gain optional `recipe?: StackRecipe` (`rss_bytes`).
- Export `parseExistingServiceEntries(raw: unknown[]): { paths: string[]; confirmedRecipes: Record<string, StackRecipe> } | undefined` from `schema.ts`. It is pure (no filesystem) and it is the two-level rule. Level 1: an entry passes when it is a string, or a plain object (not `null`, not an array) whose `path` is a string matching `servicePathSchema` (`services/<name>`). If any entry fails (a number such as `5`, `null`, an array, an object with a missing or non-matching `path`), return `undefined` immediately; do not keep that entry's siblings. Level 2 runs only for entries that passed, and only the nested `recipe` is `safeParse`d. A string contributes its path and no recipe. A plain object always contributes its path. `StackRecipeSchema.safeParse` on `recipe` decides whether `confirmedRecipes[path]` is set. A successful parse stores the recipe. A failed parse (for example `width: 0`, `start: ""`, or a whitespace-only `start`) stores nothing and still keeps the path. Return every passing path, in order. When a later entry repeats a path, keep the first entry's recipe in `confirmedRecipes` and do not replace it. This function does not drop duplicate paths; `readExistingConfig()` applies that dedupe (Task 4).

Run `npm run test:file -- test/multirepo/recipe.test.ts test/multirepo/health.test.ts test/multirepo/schema.test.ts` and `npm run typecheck`. S1–S6, S10, S11, and S12 go green, and so do the S9 cases in `schema.test.ts` that call `parseExistingServiceEntries`. Do not edit those tests. S7, S8, the S9 cases in `detect.test.ts`, and S13 stay red. Existing `commit.test.ts` / `detect.test.ts` tests stay green: a string `services` list still parses, and the new plan field is optional.

### Task 3. Idempotent sign-off workspace setup

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** scripts/seed-f11-recipe-signoff.ts, test/scripts/seed-f11-recipe-signoff.test.ts
**Covers:** none

Follow `scripts/seed-workspace-signoff.ts`. Export `seed(destination: string): { workspace: string; cloneUrl: string }`. Remove and rebuild `destination` only when it is absent, empty, or already contains this script's marker file `.seeded-by-seed-f11-recipe-signoff`. A non-empty destination without that marker throws and is left in place. Call `makeWorkspaceFixture()`, copy `fixture.root` with `fs.cpSync(..., { recursive: true })`, write the marker, and return paths rewritten under `destination`. Do not append another sidecar, stop script, `services:` block, or Makefile. Task 1's fixture already contains them; copying it once is the whole setup. No accounts, no `.maestro/signoff/*.local.json`, no ports, no processes.

The CLI guard (`process.argv[1] === fileURLToPath(import.meta.url)`) calls `seed(resolve(".maestro/runs/f11-recipe-signoff"))` and prints JSON `{ workspace, cloneUrl }`. `workspace` ends in `acme-workspace`. `.maestro/runs/` is gitignored, so a direct run does not create a commit. `tsconfig.json` includes `src/**` only; this script is checked by its test, not by `npm run typecheck`.

Write `test/scripts/seed-f11-recipe-signoff.test.ts` first, in this task. Point `seed` at a `tempDir()` destination, never at `.maestro/runs/f11-recipe-signoff`. Assert both calls return existing `workspace` and `cloneUrl` paths; the copy contains `services/api`, `services/web`, `services/shared`, `services/worker`, `services/notes`, and `remotes/billing.git`; `api/docker-compose.yml` contains `sidecar` and a healthcheck; `api/compose.yml` contains `3999`; `api/package.json` has `scripts.stop`; `api/.maestro/config.yml` contains `fixture-extra`; `worker/Makefile` contains `start`, `stop`, and `health`; `web/package.json` has `scripts.stop` and no `health` script. A second call's directory listing matches the first (skip `.git` internals the way `test/scripts/seed-workspace-signoff.test.ts` does). A non-empty unmarked directory is refused and its file survives. An empty directory is accepted.

Run `npm run test:file -- test/scripts/seed-f11-recipe-signoff.test.ts`. It goes green in this task. Do not edit `qa-plan.md` or Task 1's tests. The commit message notes that sign-off runs `node scripts/seed-f11-recipe-signoff.ts` from the repo root, in place of qa-plan's inline snippet.

### Task 4. Carry and commit confirmed recipes

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/multirepo/detect.ts, src/multirepo/commit.ts
**Covers:** S7, S8, S9

`detect()` calls `detectStackRecipe(join(workspaceRoot, service.path))` for every detected service and sets `proposedRecipe` when the result is defined. It does not write either file.

`readExistingConfig()` keeps today's other fields and adds `confirmedRecipes: Record<string, StackRecipe>`. The two-level rule lives in `parseExistingServiceEntries`, which Task 2 exports and architecture `@823bf0f` already approves. This task calls that function. It does not edit `architecture.md`, and it does not reimplement the two levels inline.

If `services` is not an array, `readExistingConfig()` returns `undefined` for the whole document and does not call `parseExistingServiceEntries`. Otherwise it calls `parseExistingServiceEntries(rawServices)` in place of today's `rawServices.every((s) => typeof s === "string")` check. When that call returns `undefined`, `readExistingConfig()` returns `undefined` for the whole document: the `services` field is absent exactly as today. That keeps `test/multirepo/detect.test.ts:539-550` green (`services: ["services/api", 5]` yields `diff === undefined`). The existing non-array `services` case stays absent too.

When the call returns a value, `confirmedRecipes` is that map. `readExistingConfig()` applies the current path dedupe to `paths`: first occurrence wins, and a later duplicate is dropped, the same `seen` filter it uses today so a duplicate never builds a self-edge in the prior-order chain. `services` is that deduped list. `docs_home`, `stack_idle_timeout`, and `controller_cap` are read as they are today when the call succeeded. `detect()` copies `confirmedRecipes[path]` onto `confirmedRecipe` and does not recompute it from the fresh scan.

`commit()` still starts with `WorkspacePlanSchema.parse(plan)`, so a recipe with `width: 0`, a blank or whitespace-only `start`, or a port outside 1–65535 throws before any write. When building `services`, keep the current `include && configured` filter and its order. An entry in that set with `recipe` is written as `{ path, recipe }` (`rss_bytes` already). An entry in that set without `recipe` is written as the path string, including when an earlier `workspace.yml` had an object for that path. An unconfigured or excluded entry is still omitted, and a plan `recipe` on it is ignored. Do not call `detectStackRecipe` from `commit()`. That mapping, today `.map((s) => s.path)` on the include-and-configured filter, is the only edit in `commit.ts`. Leave the rest of F2's `commit()` intact: the staged-changes refusal (`git diff --cached --name-only` on both `workspace.yml` and `.gitignore`) before any write; `ensureGitignored(workspaceAbs, "services/")` and `ensureGitignored(workspaceAbs, ".maestro/maestro.db*")`; rollback of `.gitignore` when `gitignoreResult.added || dbGitignoreResult.added`; and, after the successful commit and `rev-parse HEAD`, `openWorkspaceMainStore(workspaceAbs)` then `close()`, before linking services.

Run `npm run test:file -- test/multirepo/commit.test.ts test/multirepo/detect.test.ts test/multirepo/link.test.ts test/mcp/workspace.test.ts` and `npm run typecheck`. S7, S8, and S9 go green. Pre-existing tests in those files stay green. Do not edit the tests.

### Task 5. CLI detect report and MCP descriptions

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 4
**Files:** src/cli/main.ts, src/mcp/tools.ts
**Covers:** S13

No new subcommand and no `src/cli/args.ts` change. `maestro workspace commit --plan` already parses `WorkspacePlanSchema`, so a `recipe` field is accepted once Task 2 extends the schema.

In `renderWorkspaceDetect`, keep every existing section (service lines, skipped, order, cycle, order conflicts, docs home) so S17 stays green. Under each service line, append recipe lines that do not themselves contain `services/<name>`:

- `proposedRecipe` and no `confirmedRecipe`: `recipe proposed: <present command names in start, stop, health order>; ports <n, n>|no ports; width <n>; RSS <rssBytes / (1024 * 1024)> MiB`. Provenance is grouped by file, one indented line per source that won at least one field, listing every field that file won, in order start, stop, health, ports. That is what the architecture and S13 require. It overrides `mockups/09`, whose `api` block uses two lines that split fields (`start` and `stop` on one line, `health` and a combined ports list on the next), not only that mockup's sample numbers. For fixture `api` the lines are `start, stop, health and ports from docker-compose.yml` and `ports from .maestro/config.yml`. `package.json` won no field, so it has no provenance line. A source with `fields: []` gets no provenance line. Then `note: <text>` for each note, using the worker Procfile note from Task 1.
- `confirmedRecipe`: `recipe: already confirmed in workspace.yml`. JSON still carries both `confirmedRecipe` and `proposedRecipe`.
- neither: `recipe: none (no supported source found)`.

`--json` stays `JSON.stringify` of `DetectResult` (`rssBytes` in bytes). Add a trailing plain-text reminder that nothing was written, that `/maestro:configure` reviews recipes, and that `--json` includes `proposedRecipe.sources` and `notes`.

In `src/mcp/tools.ts`, register no new tool. Extend the `workspace_detect` description to say each service may include `proposedRecipe` and `confirmedRecipe`. Extend the `workspace_commit` description to say an included, configured plan entry may carry `recipe`, stored on that `workspace.yml` entry. Input schemas stay `WorkspacePlanSchema` and the existing detect args.

Run `npm run test:file -- test/cli/workspace.test.ts test/mcp/workspace.test.ts` and `npm run typecheck`. S13 goes green, and S17 stays green. Do not edit the tests.

### Task 6. Configure skill: stack recipe step

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5
**Files:** plugin/skills/configure/SKILL.md
**Covers:** none

This is plugin prose, owned by `dev`. In `## Workspace`, insert step 5, **Stack recipe**, after step 4 (Unconfigured services) and renumber Add services to 6 and Commit to 7. The Add services step currently says "loop back through steps 1-5". After the renumber that sentence sits on step 6; change the cross-reference to "loop back through steps 1-6" so a clone re-runs detection, order, docs home, unconfigured services, stack recipe, and the add-services question. Recipe confirmation runs only for services that are `include: true` and `configured` after step 4. The detect summary in step 1 also prints each service's proposal or confirmed recipe (`mockups/01-detect-summary.txt`) before any question, including unconfigured services, so a reviewer can see `worker` before deciding whether to configure it.

Step 5, per included configured service:

- `confirmedRecipe`: show it as already confirmed, note that a differing `proposedRecipe` is kept unless the user edits (`mockups/07-redetect-confirmed.txt`), and ask **keep already-confirmed recipe** (recommended), **edit recipe**, **skip recipe**. Keep copies `confirmedRecipe` onto the plan unchanged. Skip omits `recipe`.
- `proposedRecipe` without `start`: checked before either health branch. This is a config-ports-only proposal, or a Makefile, Procfile, or package.json that supplied only stop and health. Show the fields and say the recipe cannot be saved until a start command is entered. Offer only **edit recipe** (recommended) and **skip recipe**. Do not offer confirm. `StackRecipeSchema` requires `start`, so committing the proposal as-is would throw.
- `proposedRecipe` with `start` and `health`: show every field, its file provenance, width, RSS in MiB, and notes (`mockups/02-service-confirm.txt`). Ask **confirm this recipe** (recommended), **edit recipe**, **skip recipe**. Confirm renames `rssBytes` to `rss_bytes` and stores `StackRecipe`.
- `proposedRecipe` with `start` and without `health`: the same fields, plus the warning that without a health check F12 cannot report the stack as running (`mockups/06-missing-health.txt`). Ask **edit recipe** (recommended), **confirm without health check**, **skip recipe**. Against Task 1's fixture this branch is `web`.
- no proposal: say no supported source was found (`mockups/05-no-proposal.txt`) and ask nothing. `shared` is this case.

Edit (`mockups/03-edit-recipe-validation.txt`) asks `start`, `stop`, `health`, `ports`, `width`, and expected RSS in MiB, one field at a time, offering the current value. Validate ports with `parsePortsInput` and width / RSS with `parsePositiveIntInput`, and show the returned `error` verbatim. RSS is converted with `value * 1024 * 1024` only after `{ ok: true }`. On failure, keep every other field already entered and re-ask only the failed field. An empty `start` is rejected and re-asked; skip stays available. Confirm is never offered while `start` is missing. After the fields validate and `start` is a non-empty command, ask **confirm edited recipe** (recommended), **keep editing**, or **skip recipe**.

Step 7 records `recipe` only for a confirmed or kept entry. The success summary names services whose recipes were written and services left without a recipe (`mockups/08-commit-success.txt`, `mockups/04-skip-plain-entry.txt`). State that confirming a recipe starts nothing. `workspace_commit` remains the one commit exception already documented in this section.

No new test file. S14–S16 exercise this section against `node scripts/seed-f11-recipe-signoff.ts`. Run `npm run typecheck` only.

### Task 7. Docs: stack recipes in the workspace section

**Role:** tech-writer
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5
**Files:** docs/setup.md
**Covers:** none

Extend `### Multi-service workspaces` in `docs/setup.md`. Document that `services` entries are either a path string or `{ path, recipe }`; a string means the service is included and has no confirmed recipe. Document `recipe` fields `start`, optional `stop`, optional `health`, `ports`, `width`, and `rss_bytes` (bytes). Next to the section's existing all-string example, add a snippet that shows both forms in one `services` list:

```yaml
services:
  - path: services/api
    recipe:
      start: docker compose -f docker-compose.yml up -d
      stop: docker compose -f docker-compose.yml down
      health: "true"
      ports: [3000, 4100, 4200]
      width: 3
      rss_bytes: 1610612736
  - services/web
docs_home: docs/
controller_cap: 5
```

Detection proposes start, stop, health, ports, and width/RSS from compose, Makefile, Procfile, `package.json` scripts, and `.maestro/config.yml` `services:` ports; `/maestro:configure` confirms, edits, or skips each included configured service before commit. `maestro workspace detect` prints the proposal in MiB and `--json` returns `rssBytes` in bytes, including `proposedRecipe` and `confirmedRecipe`. A confirmed recipe is carried over on re-detect until the user edits or skips it. Something later treats the stack as running only when the health command succeeds; a recipe with no health command is not reported running. Place the prose in the existing workspace section, next to the current `services` / `docs_home` / `stack_idle_timeout` / `controller_cap` list and the commit paragraph. This role writes only under `docs/**`. Do not edit `src/`, `test/`, or `plugin/`.

Run `npm run typecheck` only.

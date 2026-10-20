# Built-in BMad agents: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. In this repo the controller dispatches each task through Maestro instead (see AGENTS.md).

**Goal:** Maestro ships nine built-in agents modelled on BMad V7. Projects
select them, map them onto their own tiers through weights, and patch or
extend them. This repo migrates onto them.

**Architecture:** A package-level `agents/` directory holds the definitions
and their prompts. `src/config/builtin.ts` loads it into a layer 0 of raw
role objects, with each prompt already read in. `loadConfig` lays that
layer under the merged `roles:` before every schema validation, so a
project key that names a built-in is a partial patch. The loader turns
weights into `Role.default_tier`, so routing is unchanged.

**Tech Stack:** Node >= 24.16, erasable TypeScript, `zod`, `yaml`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-bmad-agents-design.md`

## Global Constraints

- Node `>=24.16`, ESM. Erasable TypeScript only: no `enum`, `namespace` or
  parameter properties. Relative imports end in `.ts`.
- No new dependencies. Runtime dependencies stay `yaml`, `zod` and
  `@modelcontextprotocol/server`.
- Only `src/config/` and `src/runner/` read `process.env`.
- Tests never call a real model CLI. Run them with `npm test`, and type-check
  with `npm run typecheck`.
- Work test first. Workers do not commit; the controller commits.
- Built-in agent names, exactly: `explorer`, `analyst`, `pm`, `ux-designer`,
  `architect`, `po`, `dev`, `reviewer`, `tech-writer`.
- Weights, exactly: `light`, `standard`, `heavy`.
- Every built-in has `worktree: false`.
- Artifacts live at `.maestro/docs/<type>/<yyyy>-<mm>-<dd>-<name>.md`. The
  types are `brief`, `research`, `prfaq`, `prd`, `ux`, `architecture`,
  `epic` and `story`.
- `.maestro/docs/**` is always present in the loaded `docs_paths`.

## Review Focus

1. **Existing projects.** Turning built-ins on by default must not break
   tests or configs that assert on the exact role set or on `docs_paths`.
   Update those assertions to the new truth; don't weaken them.
2. **Prompt-file displacement across layers.** A built-in prompt
   overridden by `prompt_file` in `config.yml` and then by `prompt` in
   `config.local.yml` must end up with the local `prompt`. A test in
   Task 3 pins this.
3. **Error attribution.** An error in a built-in patch names the file that
   holds the patch. An error in `agents/agents.yml` itself throws a
   `ConfigError` naming `agents/agents.yml`, never a raw zod error.
4. **`agents: []`.** It must yield only the project's custom roles. A
   patch key for a built-in is then the "not enabled" error. A test in
   Task 3 pins this.
5. **Running from `dist/`.** `agents/` resolves from `dist/config/` as it
   does from `src/config/`. Both are two levels below the package root.
   Pinned by the `BUILTIN_DIR` test in Task 3.

---

### Task 1: Schema and merge for weights, agents and prompt appends

**Files:**
- Modify: `src/config/schema.ts`, `src/config/merge.ts`, `src/config/load.ts`
- Test: `test/config/load.test.ts`, `test/config/merge.test.ts`

**Interfaces:**
- Produces:
  - `WEIGHTS = ["light", "standard", "heavy"] as const` in `schema.ts`.
  - `Role` gains `weight?: "light" | "standard" | "heavy"`.
  - `RoleObject` gains optional fields:
    - `weight`;
    - `prompt_append: string` (trimmed, min 1);
    - `prompt_append_file: string` (min 1).
  - `ConfigSchema` and `LocalConfigSchema` gain:
    - `weights`: a strict object of optional tier names keyed by weight;
    - `agents`: an array of names.
  - `Config` gains `weights: Partial<Record<Weight, string>>` (default
    `{}`) and `agents?: string[]`.

- [ ] **Step 1: Write the failing tests**
  - In `load.test.ts`:
    - `"weights give the default tier"`: BASE plus
      `weights: {heavy: opus}`, with `weight: heavy` on explorer and its
      `default_tier` line removed, gives
      `cfg.roles.explorer.default_tier === "opus"`.
    - `"default_tier beats weights"`: same weights, explorer keeps
      `default_tier: sonnet`, so the result is `"sonnet"`.
    - `"weight-derived default below floor is an error"`: explorer has
      `floor: opus` and `weight: light`, with `weights: {light: free}`.
      The errors include
      `"config.yml: roles.explorer.default_tier: free (from weights.light) is below its floor opus"`.
    - `"unknown tier in weights"`:
      `"config.yml: weights.light: unknown tier nope"`.
    - `"prompt_append appends after a blank line"`: the prompt is
      `"You explore.\n\nMore."`.
    - `"prompt_append_file appends"`: same, read from `roles/x.md`.
    - `"both append fields"`:
      `"config.yml: roles.explorer.prompt_append: give prompt_append or prompt_append_file, not both"`.
    - `"missing prompt_append_file"`:
      `"config.yml: roles.explorer.prompt_append_file: roles/x.md not found"`.
    - `".maestro/docs/** is always a docs path"`: update S5 to
      `["docs/**", "**/*.md", ".maestro/docs/**"]`. With
      `docs_paths: [".maestro/docs/**"]`, the path is not duplicated.
  - In `merge.test.ts`:
    - `"weights merge per key"`: base `{light: a}` with local
      `{heavy: b}` gives `{light: a, heavy: b}`.
    - `"agents replace"`.
    - `"prompt_append and prompt_append_file displace each other"`.
- [ ] **Step 2: Run them and see them fail.** Run
  `node --test test/config/load.test.ts test/config/merge.test.ts`.
  Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - `schema.ts`:
    - Add the new fields.
    - The append-exclusivity check goes in `RoleSchema.superRefine`.
    - The `ConfigSchema` superRefine checks each `weights` value with
      `ref`.
    - The floor check uses `r.default_tier ?? c.weights?.[r.weight]`, and
      names `(from weights.<w>)` when the value came from weights.
  - `merge.ts`:
    - Merge `weights` per key and replace `agents`.
    - Add append displacement in the roles loop, mirroring the
      prompt/prompt_file logic.
  - `load.ts`:
    - `checkPromptFiles` also checks `prompt_append_file`.
    - Role construction sets `default_tier` from weights when unset,
      copies `weight`, and appends the append text with `"\n\n"`.
    - Append `.maestro/docs/**` to `docs_paths` unless it is already
      there.
    - Add `weights` and `agents` to `attribute()`'s top-level keys.
- [ ] **Step 4: Run `npm test` and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Leave the changes for the controller to review and
  commit.**

### Task 2: The `agents/` package directory

**Files:**
- Create:
  - `agents/agents.yml`;
  - `agents/{explorer,analyst,pm,ux-designer,architect,po,dev,reviewer,tech-writer}.md`;
  - `agents/NOTICE`.
- Modify: `package.json` (`files: ["dist", "agents"]`)
- Test: `test/config/builtin-files.test.ts`

**Interfaces:**
- Produces: `agents/agents.yml` maps each agent name to `description`,
  `access`, `weight`, `worktree: false`, optional `grants`, and
  `prompt_file: <name>.md`, which is relative to `agents/`. It has no
  `floor` or `default_tier`.

- [ ] **Step 1: Write the failing test** `"agents/ ships nine agents per the roster"`.
  - Parse `agents/agents.yml` with `yaml`.
  - Assert the key set equals the nine names, and each agent's
    `access`/`weight` matches the roster:
    - explorer: read/light;
    - analyst: docs/standard;
    - pm: docs/heavy;
    - ux-designer: docs/standard;
    - architect: docs/heavy;
    - po: docs/standard;
    - dev: write/heavy;
    - reviewer: read/heavy;
    - tech-writer: docs/light.
  - Assert every entry has `worktree: false` and no `floor` or
    `default_tier`.
  - Assert every prompt file exists and is non-empty.
  - Assert `NOTICE` contains `MIT` and `BMad Code, LLC`.
  - Assert `package.json` `files` includes `"agents"`.
- [ ] **Step 2: Run it and see it fail.** Run
  `node --test test/config/builtin-files.test.ts`. Expected: FAIL (no
  file).
- [ ] **Step 3: Write the files.** Each prompt is 15–40 lines of original
  text, not copied upstream text. It covers:
  - the persona name and title from the spec's roster;
  - role and principles, adapted from BMad V7;
  - the inputs it reads (upstream artifacts named in the brief);
  - the artifact it writes and its exact path convention;
  - what it must never do (read agents never edit; docs agents never
    touch code; dev never commits);
  - asking questions through Maestro's ask tool rather than guessing;
  - ending with a short report.

  Per-agent content:
  - **analyst:** brief, research and PRFAQ.
  - **pm:** a PRD with goals, users, functional and non-functional
    requirements, and success metrics.
  - **ux-designer:** UX spec with flows and states.
  - **architect:** architecture decisions with trade-offs.
  - **po:** epics and stories, sliced and ordered, each story with
    acceptance criteria.
  - **dev:** test first, implement the story, run the project's tests.
  - **reviewer:** `path:line` findings with blocking/important/minor
    severity, and a verdict.
  - **tech-writer:** concise docs that cite code.
  - **explorer:** today's explorer prompt, made project-neutral.

  `NOTICE` gives the MIT copyright line, the upstream repo URL and the
  commit `61e01f8`.
- [ ] **Step 4: Run the test and `npm test`.** Expected: PASS.
- [ ] **Step 5: Leave the changes for the controller.**

### Task 3: Built-in layer in the loader

**Files:**
- Create: `src/config/builtin.ts`
- Modify: `src/config/load.ts`; existing tests whose role-set assertions
  change
- Test: `test/config/builtin.test.ts`

**Interfaces:**
- Consumes:
  - Task 1's schema fields;
  - Task 2's `agents/agents.yml`.
- Produces:
  - `BUILTIN_DIR: string`, the absolute `agents/` path, resolved as
    `fileURLToPath(new URL("../../agents/", import.meta.url))`.
  - `loadBuiltins(dir?: string): Record<string, Record<string, unknown>>`.
    It returns raw role objects with `prompt` set to the file text and
    `prompt_file` removed, parsed with `RoleObject` plus `weight`
    required. On failure it throws
    `ConfigError(["agents/agents.yml: <path>: <msg>", ...])`.
  - `applyBuiltins(data: Obj, builtins: Record<string, Obj>, fileFor: (path: PropertyKey[]) => string): { data: Obj; errors: string[] }`.
    - Enabled set: `data.agents ?? all`.
    - Errors:
      - an unknown `agents[i]` gives
        `<file>: agents[i]: unknown agent <n>; known: <list>`;
      - a `roles.<n>` key that is a disabled built-in gives
        `<file>: roles.<n>: <n> is a built-in agent that is not enabled; add it to agents`.
    - For each enabled built-in, set
      `roles[n] = { ...builtin, ...patch }`. When the patch has
      `prompt_file`, delete the built-in `prompt`.
    - The function is pure.

- [ ] **Step 1: Write the failing tests** in `builtin.test.ts`:
  - `"no roles and no agents loads all nine"`.
  - `"agents subset"`: BASE without its `roles:` block, plus
    `agents: [dev]` and a custom role `mine`, gives role keys
    `["dev", "mine"]`.
  - `"patch on a disabled built-in"`: BASE, whose `roles.explorer` names
    a built-in, plus `agents: [dev]`. The errors include
    `"config.yml: roles.explorer: explorer is a built-in agent that is not enabled; add it to agents"`.
  - `"agents: [] keeps only custom roles"`.
  - `"patch changes only what it sets"`: `dev: {floor: sonnet}` keeps the
    built-in description, access and prompt.
  - `"prompt replaces persona"`.
  - `"local prompt beats committed prompt_file over a built-in"`.
  - `"unknown agent"`.
  - `"BUILTIN_DIR points at the package agents/"`: it ends with
    `/agents/` and `agents.yml` exists there.
  - `"broken agents.yml names the file"`: `loadBuiltins(tmpDir)` with a
    bad entry throws a `ConfigError` whose message starts
    `agents/agents.yml:`.
- [ ] **Step 2: Run them and see them fail.** Run
  `node --test test/config/builtin.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Write `builtin.ts`.
  - In `loadConfig`, call `applyBuiltins` on the committed data before
    the first `validate`. On the local path, call it on
    `mergeConfig(...).merged` before the second `validate`, attributing
    with `attribute()`.
  - Keep `loadBuiltins()` to one call per `loadConfig`.
- [ ] **Step 4: Run `npm test` and `npm run typecheck`.** Fix the existing
  tests whose role-set or "known:" assertions now include the built-ins.
  They should assert the new truth, or use `agents: []` where a fixture
  wants an isolated role set. Expected: PASS.
- [ ] **Step 5: Leave the changes for the controller.**

### Task 4: Migrate this repo

**Files:**
- Modify: `.maestro/config.yml`, `AGENTS.md` ("Dispatching work"),
  `test/config/repo-config.test.ts`
- Create: `.maestro/roles/dev.md`, `.maestro/roles/reviewer.md` (rewrite),
  `.maestro/roles/tech-writer.md`
- Delete: `.maestro/roles/ts-writer.md`, `.maestro/roles/docs-writer.md`,
  `.maestro/roles/explorer.md`

- [ ] **Step 1: Update the failing test** `repo-config.test.ts`:
  `"this repo's .maestro/config.yml loads with the built-in agents"`.
  - The role keys equal the nine built-ins.
  - Tiers:
    - `dev.default_tier === "sol"`, with `dev.floor === "luna"` and
      `dev.grants.network === true`;
    - `reviewer.default_tier === "sol"`, `reviewer.floor === "luna"`;
    - `explorer.default_tier === "free-cloud"`;
    - `tech-writer.default_tier === "free-cloud"`;
    - `pm.default_tier === "sol"`;
    - `analyst.default_tier === "luna"`.
  - `dev.prompt` contains both the built-in persona text and
    `erasable TypeScript`.
  - Every role has `worktree === false`.
  - Keep the tier-order, multiplexer, `reference_tier` and
    `worktree_links` assertions.
- [ ] **Step 2: Run it and see it fail.** Run
  `node --test test/config/repo-config.test.ts`. Expected: FAIL.
- [ ] **Step 3: Edit the files as listed in the spec's "This repo's
  migration".**
  - `.maestro/roles/dev.md`, `reviewer.md` and `tech-writer.md` hold only
    the repo-specific rules from today's ts-writer, reviewer and
    docs-writer prompts, as appendices.
  - In AGENTS.md, the role list reads: `explorer`, `reviewer`, `dev`,
    `tech-writer`, with the planning agents `analyst`, `pm`,
    `ux-designer`, `architect` and `po` also available. Remove the
    sentence about writer roles running in per-run worktrees.
- [ ] **Step 4: Run `npm test` and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Leave the changes for the controller.**

### Task 5: Document built-in agents in `docs/setup.md`

**Files:** Modify `docs/setup.md`.

- [ ] **Step 1: Add a "Built-in agents" section** covering:
  - the roster table from the spec (name, persona, access, weight,
    artifact);
  - the artifact path convention;
  - `weights` and `agents` with a YAML example;
  - patching a built-in under `roles:`;
  - `prompt` replacement versus `prompt_append` and
    `prompt_append_file`;
  - the tier resolution order;
  - the BMad attribution.

  Update any existing role examples that relied on the old repo roles.
  Check each claim against `src/config/`.
- [ ] **Step 2: Leave the changes for the controller.**

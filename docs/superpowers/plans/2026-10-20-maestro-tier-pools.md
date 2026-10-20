# Tier Pools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let each weight name a pool of tiers across runtimes, and have dispatch pick the least-used pool member, preferring another runtime for reviews.

**Architecture:** The config normalises weights to tier lists and derives default pools from the ladder. A new `src/routing/pick.ts` chooses a tier from the explicit tier, then the role default, then the pool, using 24h attempt counts from the store. `dispatch` stores the reason, and the report shows it. `costs` gains a runtime grouping.

**Tech Stack:** TypeScript (erasable only), Node >= 24.16 `node:test`, zod, node:sqlite store.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-tier-pools-design.md`

## Global Constraints

- Erasable TypeScript only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- No new dependencies.
- Only `src/config/` and `src/runner/` read `process.env`.
- Tests never call a real model CLI. Run `npm test` and `npm run typecheck`.
- Work test first.
- A single tier name in `weights` stays valid (backward compatible).
- Usage window: 24 hours (`24 * 60 * 60 * 1000` ms), counting attempts by `launched_at`.
- Review tag key: `reviews`. Its value is a run id.

## Review Focus

1. A project with no `weights` that today relies on the `pass --tier` error for weighted built-ins now gets derived pools. Existing tests asserting that error must be updated to the derived behaviour, not deleted (Task 1).
2. A `config.local.yml` that overrides one weight with a single name while the committed file uses lists: the merge must still produce lists (Task 1, test `local single-name weight overrides a committed pool`).
3. A pool where every member is unreachable, such as opencode off PATH: dispatch must fall back through `settle`, not throw (Task 3, test `all pool members unusable falls back via settle`).
4. A `reviews` tag naming a run id that doesn't exist, or one whose last attempt is on the only runtime in the pool: dispatch must still succeed (Tasks 3 and 4).
5. Attempts recorded but never launched (`launched_at` unset) must not count toward usage (Task 2, test `tierUsage ignores unlaunched attempts`).

---

### Task 1: Pools in config

**Files:**
- Create: `src/config/pools.ts`
- Modify: `src/config/schema.ts` (`WeightsSchema`, `Config.weights`, `Role`, the floor check in `superRefine` around lines 236–256)
- Modify: `src/config/load.ts:132-153` (role pool derivation, derived default)
- Modify: `.maestro/config.yml` (`weights` line)
- Test: `test/config/pools.test.ts` (new), `test/config/load.test.ts`, `test/config/merge.test.ts`

**Interfaces:**
- Produces: `Config.weights: Partial<Record<Weight, string[]>>`; `Role.pool?: string[]` (set only when the role has a `weight`, has no `default_tier`, and that weight has a pool); `derivePools(tierNames: string[]): Record<Weight, string[]>` in `src/config/pools.ts`; `asPool(v: string | string[]): string[]`.

- [ ] **Step 1: Write the failing tests** in `test/config/pools.test.ts`:
  - `derivePools` for ladders of 1 to 6 names:
    - `["a"]` → all `["a"]`
    - `["a","b"]` → light `["a"]`, standard `["a","b"]`, heavy `["b"]`
    - `["a","b","c"]` → drop `c`, then the same as the 2-tier case
    - `["free-local","free-cloud","luna","sonnet","sol","opus"]` → light `["free-local","free-cloud"]`, standard `["free-cloud","luna","sonnet"]`, heavy `["sonnet","sol"]`
  - `load.test.ts`:
    - `weights: {heavy: [sonnet, opus]}` loads as a list.
    - `heavy: sonnet` loads as `["sonnet"]`.
    - `heavy: []` and `heavy: [sonnet, sonnet]` are rejected.
    - An unknown member is reported at `weights.heavy[1]`, in the format the other `unknown tier` errors use.
    - A role whose whole pool is below its floor errors with `heavy pool (from weights.heavy) is entirely below its floor X`.
    - A pool partly below the floor loads fine.
    - With no `weights` key, a role with `weight: heavy` gets `pool` equal to `derivePools(...).heavy`.
    - With `weights: {light: free}` only, a `heavy` role has no `pool` and no `default_tier`.
    - An explicit `default_tier` wins: the role has no `pool`.
  - `merge.test.ts`: `local single-name weight overrides a committed pool`. Committed `heavy: [a, b]`, local `heavy: c`, loaded `heavy` is `["c"]`.

- [ ] **Step 2: Run `npm test` and confirm the new tests fail.**

- [ ] **Step 3: Implement.**
  - `WeightsSchema`: each key is `Name | z.array(Name).min(1).refine(unique)`.
  - Normalise with `asPool` in `load.ts` when building `cfg.weights`. When `final.weights` is undefined (the key is absent in both files), use `derivePools(tiers.map((t) => t.name))`. Today `ConfigSchema` defaults `weights` to `{}`; change it so absence stays detectable (make it `.optional()`).
  - In `superRefine`, validate each member with `ref(["weights", w, i], name)`. Replace the derived-default floor check: for a role with a weight and no `default_tier`, error only when every member's rank is below the floor's rank.
  - `Role.pool` replaces the weight-derived `default_tier`.
  - Update existing tests that expected weight → `default_tier`, or `pass --tier` for weighted roles with no weights, to the new behaviour.
  - Set this repo's `.maestro/config.yml` to `weights: {light: [free-cloud, luna], standard: [free-cloud, luna, sonnet], heavy: [sonnet, sol]}`.

- [ ] **Step 4: Run `npm test` and `npm run typecheck` until both pass.**

- [ ] **Step 5: Commit** the config files, the tests and `.maestro/config.yml` (`feat(config): weights map to tier pools`).

### Task 2: Store usage and tier_reason

**Files:**
- Modify: `src/store/migrations.ts` (append `ALTER TABLE runs ADD COLUMN tier_reason TEXT;`)
- Modify: `src/store/store.ts` (`Run.tier_reason?: string`; `Store.tierUsage`)
- Modify: `src/store/sqlite.ts` (run column list, `tierUsage`)
- Test: `test/store/sqlite.test.ts`

**Interfaces:**
- Produces: `Store.tierUsage(since: number): Map<string, number>`, the count of attempts per tier with `launched_at >= since`. `Run.tier_reason?: string`.

- [ ] **Step 1: Write the failing tests.**
  - `tierUsage counts attempts per tier since a time`: three attempts on `sol` and one on `sonnet` inside the window, one `sol` before it → `{sol: 3, sonnet: 1}`.
  - `tierUsage ignores unlaunched attempts`.
  - `tier_reason round-trips on a run`.
  - The existing `previous schema migrates…` test pattern still passes when it runs against `migrations.length - 1`.
- [ ] **Step 2: Run `npm test` and confirm the new tests fail.**
- [ ] **Step 3: Implement** with one `SELECT tier, COUNT(*) FROM attempts WHERE launched_at >= ? GROUP BY tier`.
- [ ] **Step 4: Run `npm test` and `npm run typecheck` until both pass.**
- [ ] **Step 5: Commit** (`feat(store): tier usage counts and run tier_reason`).

### Task 3: pick()

**Files:**
- Create: `src/routing/pick.ts`
- Test: `test/routing/pick.test.ts` (reuse the `tier`/`role`/`cfg` helper shapes from `test/routing/routing.test.ts`)

**Interfaces:**
- Consumes: `Role.pool` (Task 1); `resolve` and `RoutingError` (`resolve.ts`); `settle`, `skipReason`, `Placement` and `Adapters` (`settle.ts`).
- Produces:
  ```ts
  export type PickOpts = { requested?: string; reviewsRuntime?: string; reviewsMissing?: string; usage: Map<string, number>; briefChars: number; probe: Probe; adapters?: Adapters };
  export type Pick = Placement & { why: string };
  export async function pick(cfg: Config, role: Role, o: PickOpts): Promise<Pick>;
  export const USAGE_WINDOW_MS = 24 * 60 * 60 * 1000;
  ```
  The pool's weight name for `why` is `role.weight`. `reviewsMissing` is the unknown review target id, added to `why` as `review target <id> not found`.

- [ ] **Step 1: Write the failing tests** (fake probe: all on PATH unless listed):
  - `explicit tier wins`: `why === "requested"`, and the floor still raises the tier.
  - `role default`: `why === "role default"`.
  - `least used pool member wins`: pool `[sonnet, sol]`, usage `{sol: 9, sonnet: 2}` → sonnet, `fellBack: false`, `why` is `pool heavy: sonnet least used (2 vs sol 9 in 24h)`.
  - `ties go to the cheaper tier`: empty usage → the first in ladder order.
  - `members below the floor are dropped`: pool `[free-cloud, sonnet]`, floor `luna`, usage favouring free-cloud → sonnet.
  - `pool entirely below floor uses the floor tier`.
  - `unusable member skipped without fellBack`: opencode off PATH, pool `[free-cloud, luna]`, free-cloud least used → luna, `fellBack: false`.
  - `all pool members unusable falls back via settle`: → the next usable tier above, `fellBack: true`, reason `unreachable`.
  - `review prefers another runtime`: `reviewsRuntime: "codex"`, pool `[sonnet, sol]`, usage favouring sol → sonnet, and `why` ends with `; other runtime than codex`.
  - `review preference ignored when no other runtime is usable`: claude off PATH → sol.
  - `no pool and no default throws pass --tier`.
- [ ] **Step 2: Run `npm test` and confirm the new tests fail.**
- [ ] **Step 3: Implement `pick`** as in spec § Routing. `why` format: `pool <weight>: <tier> least used (<n> vs <other> <m>[, <other2> <k>] in 24h)`. With one candidate: `pool <weight>: <tier> (only candidate)`. Append `; other runtime than <rt>` when the review filter applied, and `; review target <id> not found` when `reviewsMissing` is set. In the settle fallback, prefix `why` with the pool text.
- [ ] **Step 4: Run `npm test` and `npm run typecheck` until both pass.**
- [ ] **Step 5: Commit** (`feat(routing): pick a tier from a weight pool by recent usage`).

### Task 4: Dispatch uses pick; report tier_reason

**Files:**
- Modify: `src/dispatch/launch.ts:252-280` (replace `resolve` + `settle` with `pick`; set `run.tier_reason`; `requested_tier: o.tier ?? place.tier.name` when there's no explicit tier or default)
- Modify: `src/dispatch/report.ts` (`Report.tier_reason: string | null` after `fell_back_reason`; include it in the report key list at line 39)
- Test: `test/dispatch/launch-wait.test.ts`

**Interfaces:**
- Consumes: `pick`, `USAGE_WINDOW_MS` (Task 3); `store.tierUsage`, `Run.tier_reason` (Task 2).

- [ ] **Step 1: Write the failing tests.**
  - `pooled role dispatch reports tier_reason`: a role with `pool`, fake worker → `report.tier_reason` starts with `pool `.
  - `reviews tag routes to another runtime`: dispatch run A on a codex tier, then a reviewer with `tags: {reviews: A}` whose pool has claude and codex tiers → claude tier.
  - `unknown reviews tag still dispatches` → `tier_reason` contains `review target X not found`.
  - `explicit tier reports requested`.
  - A report for a run with no `tier_reason` has `tier_reason: null`.
- [ ] **Step 2: Run `npm test` and confirm the new tests fail.**
- [ ] **Step 3: Implement.**
  - Build `usage` with `store.tierUsage(ctx.now() - USAGE_WINDOW_MS)`.
  - Resolve `reviewsRuntime` from the last attempt of `store.getRun(tags.reviews)`, or set `reviewsMissing` when the run is unknown.
  - Store `why` as `tier_reason`.
- [ ] **Step 4: Run `npm test` and `npm run typecheck` until both pass.**
- [ ] **Step 5: Commit** (`feat(dispatch): route pooled roles with pick and report tier_reason`).

### Task 5: costs by runtime

**Files:**
- Modify: `src/costs/table.ts` (`CostBy` gains `"runtime"`; `CostRow.share?: number`, the percentage of distinct runs, set only for the runtime grouping; `costTable` prints a `share` column when present)
- Modify: `src/mcp/tools.ts:235-243` (regex `^(tier|model|runtime|tag:.+)$`, description)
- Modify: `src/cli/main.ts:~375` (accept `runtime`; error text `use tier, model, runtime or tag:K`)
- Test: `test/costs/table.test.ts`

- [ ] **Step 1: Write the failing test** `grouping by runtime with share`: 3 codex runs and 1 claude run → rows `codex` (runs 3, share 75) and `claude` (runs 1, share 25). The tier/model columns join the values seen.
- [ ] **Step 2: Run `npm test` and confirm the new test fails.**
- [ ] **Step 3: Implement.** Key on `a.runtime`. A run with attempts on two runtimes counts in both groups; share is computed against the total of distinct runs.
- [ ] **Step 4: Run `npm test` and `npm run typecheck` until both pass.**
- [ ] **Step 5: Commit** (`feat(costs): group by runtime with run share`).

### Task 6: Guidance and docs

**Files:**
- Modify: `plugin/skills/maestro-dispatch/SKILL.md` ("Choosing a tier", reports section, costs line)
- Modify: `AGENTS.md` ("Dispatching work")
- Modify: `plugin/skills/start/SKILL.md`
- Modify: `docs/setup.md:~95` (the weights paragraph and example)

- [ ] **Step 1: Edit.**
  - **Dispatch skill:** omit `tier` by default, because the weight pool balances runtimes. Pass `tier` only when the plan names a tier or model, or to escalate after a weak result. Tag reviews with `tags: {reviews: <run_id>}` so they run on another runtime. The report's `tier_reason` says why the tier was chosen. `costs by: runtime` shows the runtime share.
  - **AGENTS.md:** add one bullet with the same two rules.
  - **Start skill:** the controller prompt should not tell the controller to pin a tier, and should ask it to tag reviews with `reviews: <run_id>`.
  - **setup.md:** document the list form, the derived default (the rule and this repo's example result) and the selection rule (least attempts in 24h, ties to the cheaper tier, floor, review preference, explicit tier and `default_tier` win).
- [ ] **Step 2: Run `npm test`.** Builtin-file and skill tests may check these docs.
- [ ] **Step 3: Commit** (`docs: tier pools guidance; stop pinning --tier`).

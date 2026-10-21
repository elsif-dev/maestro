# Model Rotation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rotate pooled runs across every acceptable (tier, model) pair. When a runtime is on a subscription, balance by 24h token load per runtime, prefer prepaid (free or subscription) candidates over api ones, and let roles list their acceptable models.

**Architecture:** A new role key `models` expands at load time into `Role.candidates`. A weight pool expands into the same field when there is no `models`. A new store query `modelUsage(since)` returns tokens and attempts per (runtime, tier, model). A new pure module `src/routing/rotate.ts` ranks candidates. `pick.ts` uses it in place of the tier-level least-used sort and launches the chosen model.

**Tech Stack:** Node >=24.16, erasable TypeScript (ESM), zod, node:sqlite, `node:test`.

**Spec:** `docs/superpowers/specs/2026-10-21-maestro-model-rotation-design.md`

## Global Constraints

- Erasable TS only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- No new dependencies. No migration (the `attempts` table already has `tok_input`, `tok_output`, `tok_cache_write`).
- Only `src/config/` and `src/runner/` read `process.env`.
- Tests never call a real model CLI. Run them with `npm test`. Work test first.
- Window: `USAGE_WINDOW_MS` (24h) from `src/routing/pick.ts`.
- Token load = `tok_input + tok_output + tok_cache_write`. Cache reads are excluded.
- Prepaid = the tier's `price` has every field 0, or `billing[tier.runtime].mode === "subscription"`. A tier with no `price` is not free.
- Subscription mode is on iff some entry in `cfg.billing` has `mode: "subscription"`.

## Review Focus

- A model name containing `/` (`opencode/big-pickle`) in a `models` entry: `free-cloud/opencode/big-pickle` must resolve to tier `free-cloud`, model `opencode/big-pickle`. The bare string `opencode/big-pickle` (no tier prefix) is an unknown tier error.
- Burst dispatch: several dispatches before any attempt reports tokens must not all land on one runtime. In-flight attempts count at the runtime's mean (Task 3 test).
- `billing` absent or malformed (`cfg.billing` is `unknown`): routing must behave as no-subscription mode, not throw (Task 3 test).
- Reviews: when the only other-runtime candidates are api class and a same-runtime candidate is prepaid, the other runtime still wins. The review filter runs before the class split (Task 4 test).
- Roles with `default_tier` or an explicit `--tier` ignore `models` entirely (Task 4 test).

---

### Task 1: Store `modelUsage`

**Files:**
- Modify: `src/store/store.ts` (interface, next to `tierUsage`)
- Modify: `src/store/sqlite.ts` (next to `tierUsage`)
- Test: `test/store/sqlite.test.ts`

**Interfaces:**
- Produces, in `src/store/store.ts`:
  ```ts
  export type ModelUsage = { runtime: string; tier: string; model: string; attempts: number; counted: number; tokens: number };
  modelUsage(since: number): ModelUsage[];
  ```
  `attempts` = attempts with `launched_at >= since`. `counted` = those where any of the three token columns is non-null. `tokens` = SUM of `COALESCE(tok_input,0)+COALESCE(tok_output,0)+COALESCE(tok_cache_write,0)`. Grouped by runtime, tier, model.

- [ ] **Step 1:** Write test `modelUsage sums tokens and counts per runtime, tier and model`. Copy the setup of the existing `tierUsage` test. Insert attempts: sol/codex/gpt-6-sol at t=200 with input 100, output 50, cache_write 10, cache_read 999. A second sol attempt at t=300 with no tokens. free-cloud/opencode/`opencode/big-pickle` at t=150 with input 5. One attempt at t=50 (before the window). Assert that `s.modelUsage(100)`, sorted by tier then model, deep-equals `[{runtime:"opencode",tier:"free-cloud",model:"opencode/big-pickle",attempts:1,counted:1,tokens:5},{runtime:"codex",tier:"sol",model:"gpt-6-sol",attempts:2,counted:1,tokens:160}]`.
- [ ] **Step 2:** `npm test`, expect FAIL (`s.modelUsage is not a function`).
- [ ] **Step 3:** Implement it as one `GROUP BY runtime, tier, model` query. Wrap the numbers in `Number(...)`, following `tierUsage`.
- [ ] **Step 4:** `npm test`, expect PASS.
- [ ] **Step 5:** Commit `store: modelUsage per runtime/tier/model`.

### Task 2: Role `models` and `Role.candidates`

**Files:**
- Modify: `src/config/schema.ts` (`Role` type, `RoleObject`, the merged-config `superRefine` around the `default_tier`/floor checks)
- Create: `src/config/candidates.ts`
- Modify: `src/config/load.ts:135-148` (role building)
- Modify: `.maestro/config.yml` (`dev`, `reviewer`)
- Test: `test/config/candidates.test.ts`, `test/config/load.test.ts`, `test/config/merge.test.ts`, `test/config/repo-config.test.ts`

**Interfaces:**
- Produces, in `src/config/schema.ts`: `export type Candidate = { tier: string; model: string };`. `Role` gains `models?: string[]` (raw entries) and `candidates?: Candidate[]`.
- Produces, in `src/config/candidates.ts`:
  ```ts
  /** Resolve one `models` entry against the tiers: `tier` or `tier/model`, split at the first `/` only when the prefix is a known tier. */
  export function parseEntry(entry: string, tiers: { name: string; models: string[] }[]): { tier: string; model?: string } | { error: string };
  /** Expand entries to candidates in entry order, a bare tier giving all its models in tier order. */
  export function expand(entries: string[], tiers: { name: string; models: string[] }[]): Candidate[];
  ```
  The error strings are `unknown tier x` and `unknown model y on tier x`. A bare entry that is not a tier gives `unknown tier <entry>`. When no prefix before any `/` is a tier, the error names the whole entry.

- [ ] **Step 1:** Write `test/config/candidates.test.ts`. The tiers are `free-cloud: [opencode/big-pickle, opencode/nemotron-3-ultra-free]` and `luna: [gpt-6-luna]`. Cases:
  - `parseEntry("free-cloud")` → `{tier:"free-cloud"}`
  - `parseEntry("free-cloud/opencode/nemotron-3-ultra-free")` → `{tier:"free-cloud", model:"opencode/nemotron-3-ultra-free"}`
  - `parseEntry("opencode/big-pickle")` → `{error:"unknown tier opencode/big-pickle"}`
  - `parseEntry("luna/gpt-9")` → `{error:"unknown model gpt-9 on tier luna"}`
  - `expand(["luna","free-cloud"])` → `[{luna,gpt-6-luna},{free-cloud,opencode/big-pickle},{free-cloud,opencode/nemotron-3-ultra-free}]`
- [ ] **Step 2:** Add schema tests to `test/config/load.test.ts`, following its existing invalid-config cases:
  - `models: []` → error `roles.dev.models: must list at least one model`
  - an unknown tier → `roles.dev.models.0: unknown tier x`
  - `models: [luna, luna/gpt-6-luna]` → `roles.dev.models: duplicate model luna/gpt-6-luna`
  - a valid `models` list loads as `role.candidates` equal to `expand(...)` and leaves `role.pool` unset
  - a role with `weight: standard`, `floor: luna` and no `models` gets `candidates` for the pool tiers at or above `luna`, every model of each, in pool order. With `weights.standard: [free-cloud, luna, sonnet]` that is luna, then sonnet.
  - a role with `default_tier` has no `candidates`
  - a role with `models` and `floor: sonnet` keeps `free-cloud` candidates (floor not applied)
- [ ] **Step 3:** Add to `test/config/merge.test.ts`: a local `roles.dev.models: [sonnet]` replaces the committed list entirely.
- [ ] **Step 4:** `npm test`, expect FAIL.
- [ ] **Step 5:** Implement:
  - `RoleObject` gets `models: z.array(z.string().min(1)).min(1, "must list at least one model").optional()`.
  - In the merged-config `superRefine`, call `parseEntry` per entry and report each error at `["roles", name, "models", i]`. Report a duplicate of the expanded (tier, model) pair at `["roles", name, "models"]` as `duplicate model <tier>/<model>`.
  - In `load.ts`: when `r.models` is set and there is no `default_tier`, set `role.models` and `role.candidates = expand(r.models, tiers)`. Otherwise, when a pool is set, set `role.candidates = expand(poolAtOrAboveFloor, tiers)`. If the floor filter empties the pool, use `[floor]`, matching `pick.ts` today. Keep `role.pool` as today.
- [ ] **Step 6:** In `.maestro/config.yml`, add `models: [free-cloud, luna, sonnet, sol]` under `dev` and `reviewer`. Keep `floor: luna`. If `test/config/repo-config.test.ts` pins roles, extend it to assert that dev's candidates start with `free-cloud`/`opencode/big-pickle`.
- [ ] **Step 7:** `npm test`, expect PASS.
- [ ] **Step 8:** Commit `config: role models list expands to candidates`.

### Task 3: `rotate` ranking

**Files:**
- Create: `src/routing/rotate.ts`
- Test: `test/routing/rotate.test.ts`

**Interfaces:**
- Consumes: `ModelUsage` (Task 1), `Candidate`/`Tier`/`Config` (Task 2).
- Produces:
  ```ts
  export type Ranked = { tier: Tier; model: string; cls: "prepaid" | "api" };
  export type Ranking = { order: Ranked[]; why: string };
  /** Runtimes whose billing entry has mode subscription. Never throws on malformed billing. */
  export function subscriptions(billing: unknown): Set<string>;
  export function isFree(t: Tier): boolean;
  /** Order usable candidates best first and explain the head. `cands` are already filtered for usability and review runtime. */
  export function rotate(cands: { tier: Tier; model: string }[], usage: ModelUsage[], subs: Set<string>, tiers: Tier[], label: string): Ranking;
  ```
  `label` is `"rotation"` or `"rotation <weight>"`, supplied by `pick`.

Algorithm (from the spec):
- **No subscriptions** (`subs.size === 0`): one class, `cls` = `"prepaid"` for every candidate. Sort by the candidate's `attempts` (the matching usage row, or 0). Ties go to ladder index, then the index of the model in `tier.models`. Why: `${label} (24h runs): <tier> <model> <n> vs <tier> <model> <n>, ...`.
- **Subscription mode:** each candidate gets a class. Prepaid candidates come before api ones. Within a class:
  - `est(runtime)` = runtime tokens / runtime `counted`. If the runtime has no counted attempts, use all tokens / all `counted`. Otherwise 0.
  - A row's load = `tokens + (attempts - counted) * est(runtime)`.
  - Runtime load = the sum of its rows' loads (every usage row of that runtime, not only candidates).
  - Model load = the load of its (tier, model) row.
  - Sort by runtime load, then model load, then ladder index, then model index.
  - Why: `${label} (subscription, 24h tokens): <tier> <model>; <runtime> <load> vs <runtime> <load>, ...` (other runtimes in the head's class). Append `; api held back: <tier>, ...` when api candidates exist and a prepaid one leads.
  - Format loads as `fmt(n)`: below 1000 → integer, below 1e6 → `x.yk`, otherwise `x.yM`.
- A single candidate: why `${label}: <tier> <model> (only candidate)`.

- [ ] **Step 1:** Write `test/routing/rotate.test.ts`, building tiers as in `pick.test.ts`, with prices set:
  - `subscriptions` returns `{claude}` for `{claude:{mode:"subscription"},codex:{mode:"api"}}`, and an empty set for `undefined`, `"x"` and `{claude:null}`.
  - no-subs: free-cloud big-pickle with 3 attempts, nemotron with 0, luna with 1 → head `free-cloud`/`nemotron`. Why starts `rotation (24h runs): free-cloud nemotron 0 vs`.
  - subs `{claude, codex}`: codex 1.2M tokens, claude 3.4M, opencode free 0.3M → order runtimes opencode, codex, claude.
  - subs `{claude}` only: luna/codex is api → the claude and free candidates come first. Luna is last, and the why contains `api held back: luna`.
  - subs `{claude}`, only api candidates → head is the cheapest-load api candidate, with no "held back" note.
  - in-flight: codex has 1 counted attempt of 1000 tokens plus 4 uncounted, claude has 1 counted of 3000 → codex load 5000 > 3000 → claude first.
  - model level: a free-cloud model with 10 tokens and another with 0, both in opencode, opencode lowest → the 0-token model first.
  - `fmt` through the why: 1_200_000 → `1.2M`, 1500 → `1.5k`.
- [ ] **Step 2:** `npm test`, expect FAIL.
- [ ] **Step 3:** Implement `rotate.ts` as above.
- [ ] **Step 4:** `npm test`, expect PASS.
- [ ] **Step 5:** Commit `routing: rotate ranks candidates by class and token load`.

### Task 4: `pick` uses candidates and rotation; launch passes `modelUsage`

**Files:**
- Modify: `src/routing/pick.ts`
- Modify: `src/dispatch/launch.ts:264`
- Test: `test/routing/pick.test.ts` (update existing `usage: Map` callers), any other `pick(` or `tierUsage` callers in `test/`

**Interfaces:**
- Consumes: `rotate`, `subscriptions` (Task 3); `Role.candidates` (Task 2); `store.modelUsage` (Task 1).
- Produces: `PickOpts.usage: ModelUsage[]` (replaces `Map<string, number>`). `Pick` is unchanged in shape. `model` is now the rotated model.

Behaviour:
- The `requested`/`default_tier` branch is unchanged.
- No `role.candidates` → `RoutingError` with today's message.
- Map candidates to tiers and drop those whose tier fails `skipReason` (keep the per-tier cache). Apply the review filter to the usable candidates first, as today.
- Call `rotate(usable, o.usage, subscriptions(cfg.billing), cfg.tiers, role.models ? "rotation" : \`rotation ${role.weight ?? "pool"}\`)`. Return the head, with `why = ranking.why + skipNote + reviewNote + missingNote`.
- No usable candidate: `settle` from the first candidate's tier, as today. The why uses the same `rotate` over all candidates.
- Remove `poolWhy`. The tier-level floor filtering moves to load (Task 2), so delete it here.
- `launch.ts`: `usage: store.modelUsage(ctx.now() - USAGE_WINDOW_MS)`. If nothing else calls `tierUsage`, leave it; do not delete it in this task.

- [ ] **Step 1:** Update the existing `pick.test.ts` cases to the new `usage` shape (`ModelUsage[]`) and to give roles `candidates` in place of `pool`/`floor`. Keep their expectations, except that `why` strings change from `pool <w>:` to `rotation <w> (24h runs):`. Add:
  - `rotates models within one tier`: candidates are free-cloud big-pickle and nemotron, and big-pickle has 2 attempts → `model === "nemotron"`, `tier.name === "free-cloud"`.
  - `subscription billing prefers prepaid over api`: `cfg.billing = {claude:{mode:"subscription"}}`, candidates luna and sonnet, luna with zero usage → `tier.name === "sonnet"`.
  - `review prefers another runtime before class`: billing `{codex:{mode:"subscription"}}`, `reviewsRuntime:"codex"`, candidates luna (prepaid) and sonnet (api) → sonnet, with why containing `other runtime than codex`.
  - `default_tier ignores candidates` and `requested tier ignores candidates`.
  - `malformed billing behaves as no subscription`: `cfg.billing = "oops"` → no throw, and the why contains `(24h runs)`.
- [ ] **Step 2:** `npm test`, expect FAIL.
- [ ] **Step 3:** Implement the changes to `pick.ts` and `launch.ts`.
- [ ] **Step 4:** `npm test` and `npx tsc --noEmit`, expect both clean.
- [ ] **Step 5:** Commit `routing: pick rotates (tier, model) candidates by billing class`.

### Task 5: Docs

**Files:**
- Modify: `docs/setup.md`, `README.md` (wherever `weights`/`floor`/pools are described)
- Modify: `plugin/skills/maestro-dispatch/SKILL.md` (only if it describes pool selection; this goes to `dev`, not `tech-writer`)

- [ ] **Step 1:** Document `roles.<r>.models` (entry forms, replaces the pool, floor not applied), rotation at model level, the prepaid/api classes, and how `billing` `mode: subscription` turns on token balancing. Show one `config.local.yml` billing example. Point to `costs --by runtime`.
- [ ] **Step 2:** Commit `docs: model rotation and role models`.

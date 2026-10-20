# Maestro tier pools design

Date: 2026-10-20. Branch: `feat/tier-pools`.

## Problem

Since 2026-10-20, about 92% of runs went to codex: sol had 156 runs ($72.20) and luna 80, against 8 on free-cloud, 8 on opus and 4 on sonnet. There are two causes:

1. `weights` maps each weight to exactly one tier. This repo sets `heavy: sol`, and the built-in agents put `dev`, `reviewer`, `pm` and `architect` at `heavy`, so all of them run on sol.
2. Controllers and the main session pin `--tier sol` in their briefs.

## Goal

Spread runs across runtimes (claude, codex, opencode) by default, without giving up role floors, health checks or fallback. Reviews should run on a different runtime from the work they review. An explicit tier still wins.

## Config

### Pools

A weight can name one tier or a list of tiers:

```yaml
weights:
  light: [free-cloud, luna]
  standard: [free-cloud, luna, sonnet]
  heavy: [sonnet, sol]
```

A single name (`heavy: sol`) is still valid and means a pool of one. The schema accepts `Name | Name[]`. A list must be non-empty and have no duplicates. The loaded `Config.weights` is `Partial<Record<Weight, string[]>>`, always as lists. `config.local.yml` merges weights key by key, as today.

### Derived default

When the merged config has no `weights` key at all, Maestro derives all three pools from the tier ladder, which is listed cheapest first:

1. Let `L` be the ladder. When it has 3 or more tiers, drop the last (most expensive) tier, so it is used only through an explicit tier or fallback.
2. Let `n = |L|` and `w = ceil(n / 3)`.
3. `light = L[0 .. w-1]`, `heavy = L[n-w .. n-1]`, `standard = L[w-1 .. n-w]` (the middle plus one neighbour on each side, clamped to `L`).

For this repo's ladder (free-local, free-cloud, luna, sonnet, sol, opus), that gives light `[free-local, free-cloud]`, standard `[free-cloud, luna, sonnet]` and heavy `[sonnet, sol]`. For n = 1, every pool is that tier. For n = 2, light is `[a]`, standard is `[a, b]` and heavy is `[b]`.

When a project sets `weights` with only some keys, the keys it leaves out stay unset, as today, and a role with such a weight and no `default_tier` needs `--tier`.

### Roles

`Role.default_tier` is set only from an explicit `default_tier`. A role with a `weight` and no `default_tier` gets `Role.pool: string[]`, its weight's pool. Validation:

- Every pool member must be a known tier (`weights.<w>[i]: unknown tier x`).
- It is an error when every member of a role's pool is below its `floor`: `heavy pool (from weights.heavy) is entirely below its floor x`. Members below the floor are dropped at dispatch.
- The existing check that an explicit `default_tier` is not below the floor stays.

## Routing

The new `src/routing/pick.ts` replaces the `resolve` and `settle` pair in `dispatch`. `settle`, `after` and `skipReason` are unchanged.

```ts
pick(cfg, role, {
  requested?: string,          // explicit tier
  reviewsRuntime?: string,     // runtime of the run under review
  usage: Map<string, number>,  // attempts per tier in the window
  briefChars, probe, adapters,
}): Promise<Placement & { why: string }>
```

The rules, in order:

1. **Explicit tier.** With `requested`, call `resolve` then `settle`, as today. `why` is `"requested"`.
2. **Role default.** With `role.default_tier`, do the same. `why` is `"role default"`.
3. **Pool.** Otherwise, with `role.pool`:
   - The candidates are the pool members at or above the floor, in ladder order. When none qualify, the candidate is the floor tier itself.
   - When `reviewsRuntime` is set and at least one candidate on another runtime is usable, keep only the candidates on other runtimes.
   - Sort the candidates by `usage` ascending, then by ladder position. The first candidate whose `skipReason` is null wins, with `fellBack: false`. Skipping an unusable pool member is pool selection, not fallback.
   - When no candidate is usable, call `settle` from the first sorted candidate, which reports `fellBack` and its reason as today.
   - `why` names the pool, the chosen tier, the counts, and the review preference when it applied. For example: `pool heavy: sonnet least used (2 vs sol 9 in 24h); other runtime than codex run <id>`.
4. **Nothing to route.** With no pool either, throw today's `pass --tier` error.

**Usage window.** The usage count is the number of attempts per tier with `launched_at >= now - 24h`, across all roles and runs in the store. It comes from a new store method `tierUsage(since: number): Map<string, number>`.

**The run under review.** A dispatch whose `tags` include `reviews: <run_id>` sets `reviewsRuntime` to the runtime of that run's last attempt. An unknown run id is ignored, and `why` says `review target <id> not found`. This needs no new dispatch field.

## Report and store

- `runs` gains a `tier_reason TEXT` column (a new migration). `dispatch` writes `why` to it.
- `Report` gains `tier_reason: string | null`, after `fell_back_reason`. Older runs show `null`.

## Costs

`CostBy` gains `"runtime"`. `costs by: runtime` groups attempts by `attempt.runtime` and adds a `share` column, the percentage of runs in the filter. The MCP `costs` tool and the CLI `--by` accept `runtime`.

## Guidance

- `plugin/skills/maestro-dispatch/SKILL.md`, "Choosing a tier": omit `tier` by default, because the role's weight pool balances runtimes. Pass `tier` only when the plan names a specific tier or model, or to escalate after a weak result. When dispatching a review, tag it `reviews: <run_id>` so it lands on another runtime. Explain `tier_reason`.
- `AGENTS.md`, "Dispatching work": do not pin `--tier`, and tag reviews with `reviews: <run_id>`.
- The start skill's controller prompt guidance gets the same two rules.
- `docs/setup.md`: document pools, the derived default and the selection rule.

## This repo

`.maestro/config.yml`:

```yaml
weights:
  light: [free-cloud, luna]
  standard: [free-cloud, luna, sonnet]
  heavy: [sonnet, sol]
```

`agents/agents.yml` keeps its weights: dev, reviewer, pm and architect stay `heavy`, which now means sonnet or sol.

## Testing

All tests use fake probes and in-memory stores. No model CLI is called.

- Schema: a single name or a list; empty lists and duplicates are rejected; unknown members are reported with their path; a pool entirely below the floor is an error.
- Derivation: ladders of 1, 2, 3, 5 and 6 tiers, and partial `weights` left alone.
- `pick`: explicit tier, role default, least-used choice, ties going to the cheaper tier, floor filtering, a pool entirely below the floor, an unusable member skipped without `fellBack`, all members unusable falling back through `settle`, the review runtime preference applying and being ignored when no other runtime is usable, and the `why` text.
- Store: `tierUsage` respects the window.
- Report: `tier_reason` is present, and `null` for old runs.
- Costs: the `runtime` grouping and its share.

## Overlap

`feat/bmad-feature-workflow` adds a `workflow` key next to `WeightsSchema` in `schema.ts` and lines next to it in `load.ts` and `merge.ts`, and adds a `qa` role at `standard` in `agents.yml`. The edits are adjacent, not conflicting. `qa` gets the standard pool.

## Out of scope

Per-tier weights inside a pool, cost-weighted shares, and a runtime-share line in `status`.

# Maestro model rotation design

Date: 2026-10-21. Branch: `feat/model-rotation`.

## Problem

Tier pools (2026-10-20) rotate across tiers, but each tier always launches `models[0]`. The other models are only fallbacks. In the 24h before this spec, free-cloud ran 7 attempts, all on `opencode/big-pickle`, and `opencode/nemotron-3-ultra-free` ran none. Rotation also counts runs, not tokens. One sol dev run can burn 50 times the tokens of a review, so run counts say little about how fast a subscription quota drains.

`billing` already records which runtimes are on a subscription, but only the `costs` footer reads it.

## Goal

When runtimes are on subscriptions, spread work across every acceptable (tier, model) pair, free opencode models included, so each plan's quota lasts longer. Roles list their acceptable models. These still hold: an explicit tier wins, health/grants/context checks run, fallback works, and reviews prefer a different runtime.

## Config

### Role `models`

A role may list its acceptable models:

```yaml
roles:
  dev:
    models: [free-cloud, luna, sonnet, sol]
  reviewer:
    models: [free-cloud, luna/gpt-6-luna, sonnet]
```

- An entry is `tier` (every model of that tier, in its order) or `tier/model`. A model name can itself contain `/` (`opencode/big-pickle`), so an entry splits at the first `/` only when the text before it is a known tier name. Otherwise the whole entry is a tier name.
- Validation (zod, on the merged config): the tier must exist (`roles.<r>.models[i]: unknown tier x`), the model must be listed on that tier (`unknown model y on tier x`), and the expanded list has no duplicate (tier, model) pairs. The list must be non-empty.
- `models` replaces the role's weight pool. `floor` does not apply to it: the list is the role's explicit choice. `default_tier` and an explicit `--tier` still take precedence, as today.
- `config.local.yml` replaces a role's `models` as a whole, like other role fields.
- The loaded `Role` gets `candidates?: { tier: string; model: string }[]`. When the role has `models`, it is that list expanded. Otherwise it is the weight pool expanded to every model of each pool tier. `Role.pool` stays for compatibility and validation messages.

The existing floor rule applies only to weight-pool candidates, and works as today: members below the floor are dropped, and a pool entirely below the floor is an error.

### This repo

`.maestro/config.yml`: `dev` and `reviewer` get `models: [free-cloud, luna, sonnet, sol]`. Their `floor: luna` stays, so `settle`/`after` fallback and `--tier` checks behave as before.

## Routing

`pick` keeps its order of precedence: an explicit tier, then `default_tier`, then rotation over `role.candidates`. `settle`, `after` and `skipReason` are unchanged. Fallback after a failed attempt still walks the tier's later models, then later tiers.

### Candidate selection

1. Expand `role.candidates`. Drop candidates whose tier fails `skipReason` (results are cached per tier, as today).
2. Reviews: if any usable candidate runs on a different runtime from the reviewed run, keep only those, as today.
3. **Classes.** A candidate is *prepaid* when its tier's prices are all zero, or `billing[tier.runtime].mode` is `subscription`. Otherwise it is *api*. Api candidates are considered only when no prepaid candidate is usable.
4. **Metric.**
   - *Subscription mode* (some runtime in the merged `billing` has `mode: subscription`): score with tokens. A runtime's load is the sum of `tok_input + tok_output + tok_cache_write` over its attempts in the 24h window (`USAGE_WINDOW_MS`). Cache reads are left out because they barely count against quotas. An attempt with no token counts yet (in flight, or never reported) counts as that runtime's mean tokens per counted attempt in the window, or the mean across all runtimes when that runtime has none, or 0 when there is no data at all.
   - *No subscription configured:* everything is one class, scored by attempt count. That is today's rule at model level.
5. **Choice.** In the active class, take the runtime with the lowest load. Within it, take the (tier, model) with the lowest load by the same measure, keyed by (tier, model). Ties go to ladder order, then the tier's model order. In no-subscription mode there is no runtime step: take the (tier, model) with the fewest attempts, with ties going to ladder order, then model order.
6. If no candidate is usable, keep today's behaviour: `settle` from the lowest-scored candidate's tier.

The placement launches the chosen model, not `models[0]`.

### Store

Add `modelUsage(since): { runtime; tier; model; attempts; counted; tokens }[]` to `Store`. It is one `GROUP BY runtime, tier, model` query over `attempts`, with `counted` being the attempts that have token counts. No migration is needed. `launch.ts` passes this into `pick` in place of `tierUsage`. `tierUsage` stays until nothing uses it.

### `tier_reason`

`why` names the class, the metric and the comparison:

- `rotation (subscription, 24h tokens): luna gpt-6-luna; codex 1.2M vs claude 3.4M, opencode 0.3M; api held back: sol` plus the existing skip, review and missing-target notes.
- `rotation (24h runs): free-cloud opencode/nemotron-3-ultra-free 0 vs luna gpt-6-luna 12, ...`
- `rotation: x (only candidate)`.

Token figures are rounded to k/M. The `pool <weight>` prefix becomes `rotation`, followed by `<weight>` when the candidates come from a weight pool.

## Scope

Rotation applies to every role that rotates (no explicit tier and no default), readers included, because reviews also burn quota. Only the config of this repo's `dev` and `reviewer` changes. Out of scope: per-plan quota weights (`share`), configurable windows, and status UI. `costs --by runtime` already shows tokens per runtime.

## Testing

Test first, with no real model CLI:

- `test/config/`: parsing `models` (a bare tier, `tier/model`, a model containing `/`), unknown tier/model, duplicates after expansion, local replace, and `candidates` from a weight pool with the floor applied.
- `test/routing/pick.test.ts`: model-level rotation within one tier; prepaid before api; api used when no prepaid candidate is usable; token scoring picks the lowest runtime, then the lowest model; the in-flight mean estimate; no-billing falls back to attempt counts; the review runtime exclusion still works; explicit tier and default still win; the `why` strings.
- `test/store/`: `modelUsage` sums and `counted`.

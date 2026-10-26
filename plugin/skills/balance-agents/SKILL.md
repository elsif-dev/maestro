---
name: balance-agents
description: Use when subscription runtimes' budgets are uneven or the user asks to rebalance them.
---

# Balance subscription budgets

## Review the current split

Call `balance_agents { dry_run: true }` (CLI fallback: `maestro balance-agents --dry-run`) and show its table with runtime, source, window, used, resets in, R (%/day), current share, and new share. `R` is the share of budget left divided by hours until the binding window resets; a higher value means the runtime can spend sooner. Dispatch rotation already reorders measured subscription runtimes by R; this command shows that split and applies overrides.

Free tiers and API-billed runtimes appear under `excluded`: they are never budget-balanced. A `source: none` row has no budget signal yet, so it keeps its load-order spot. For `claude` and `codex` the signal comes only from their CLIs (the run log's rate-limit event, the Codex rollout file), so a configured budget does not apply; the row fills in after a recent run there. For any other runtime, suggest adding `billing.<rt>.budget: { tokens, window }` to the git-ignored `.maestro/config.local.yml`:

```yaml
billing:
  <rt>:
    mode: subscription
    budget: { tokens: 2000000, window: "7d" }
```

Claude and Codex report budgets from their CLIs, but still need `billing.<rt>.mode: subscription` or they are excluded. If the tool says `no subscription runtimes configured`, point the user to setting those modes or running `maestro:configure`.

## Apply a rebalance

Before a non-dry-run apply, and before any `set` or `clear` override, ask with `AskUserQuestion` (put the recommended choice first). Overrides multiply R and persist in the local store until cleared. A dry-run with `set` previews a hypothetical without persisting it.

Apply with `balance_agents {}` or `balance_agents { set: { codex: 2 } }` / `balance_agents { clear: ["codex"] }`. CLI fallback: `maestro balance-agents [--set runtime=weight] [--clear runtime]`. Report the resulting table and any overrides now in effect.

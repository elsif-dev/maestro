---
name: tune
description: Use when subscription runtimes' budgets are uneven or the user asks to tune their budget shares.
---

# Tune subscription budgets

## Review the current split

Call MCP `tune { dry_run: true }` (CLI fallback: `maestro tune --dry-run`) and show its table with runtime, source, window, used, resets in, R (%/day), current share, and new share. `R` is the share of budget left divided by hours until the binding window resets; a higher value means the runtime can spend sooner. Dispatch rotation already reorders measured subscription runtimes by R; this command shows that split and applies overrides.

Free tiers and API-billed runtimes appear under `excluded`: they are never budget-tuned. A `source: none` row has no budget signal yet, so it keeps its load-order spot. A stale row shows an expired snapshot and is excluded from the proposed share. On CLI, a row with a configured Grok subscription shows its stored snapshot, or the configured fallback if no snapshot exists; CLI tune skips the live probe. Dispatch and `maestro mcp` perform the Grok live probe.

For Claude and Codex the signal comes only from their CLIs (the run log's rate-limit event, the Codex rollout file), so a configured budget does not apply; the row fills in after a recent run there. For any other runtime, suggest adding `billing.<rt>.budget: { tokens, window }` to the git-ignored `.maestro/config.local.yml`:

```yaml
billing:
  <rt>:
    mode: subscription
    budget: { tokens: 2000000, window: "7d" }
```

Claude and Codex report budgets from their CLIs, but still need `billing.<rt>.mode: subscription` or they are excluded. If the tool says `no subscription runtimes configured`, point the user to setting those modes or running `maestro:configure`.

## Apply a tune

Before a non-dry-run apply, and before any `set` or `clear` override, ask with `AskUserQuestion` (put the recommended choice first). Overrides multiply R and persist in the local store until cleared. A dry-run with `set` previews a hypothetical without persisting it.

Apply with MCP `tune {}` or `tune { set: { codex: 2 } }` / `tune { clear: ["codex"] }`. CLI fallback: `maestro tune [--set runtime=weight] [--clear runtime]`. Report the resulting table and any overrides now in effect.

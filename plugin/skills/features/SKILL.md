---
name: features
description: Use when checking which Maestro feature toggles (merge_queue, auto_merge, and any new ones) are on, off, or auto-detected, and why.
---

# Feature toggles

Call `features_list` (MCP; no args) or `maestro features [--json]` (CLI). Each entry reports a toggle's `name`, effective `value`, `source` (`default`, `auto-detected`, `config.yml` or `config.local.yml`), and an optional `note` explaining an auto-detected value (for example, a GitHub merge queue found on the default branch).

`config.local.yml` overrides `config.yml`, which overrides auto-detection, which overrides the default. Report whichever layer actually won for each toggle, not just its final value.

New toggles appear in the list automatically as they are added to the registry; this skill needs no changes to cover them.

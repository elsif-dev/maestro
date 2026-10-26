# Sign-off: T65 balance-agents: rebalance runtime rotation by subscription token budget
**Feature:** T65 balance-agents: rebalance runtime rotation by subscription token budget (#65)
**Readiness:** Verified
**Readiness note:** S9: setup script + printed dry-run command render the table

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | Budget source registry selects Claude, Codex, and generic configured sources; configured budgets produce a clamped rolling snapshot and remain extensible for a later runtime | automated | n | Pass |  |  |
| S2 | Claude reader parses the latest `rate_limit_event`; Codex reader finds the matching `rate_limits` record under a supplied temporary `codexHome`; missing, garbled, unmatched, and absent-home inputs return null; expired windows are stale | automated | n | Pass |  |  |
| S3 | Sustainable rate matches the worked grok/codex/claude example, chooses the minimum binding window, applies the 0.25h reset floor and override multiplier, and returns 0 during a rate-limit cooldown | automated | n | Pass |  |  |
| S4 | Rotation reorders only budgeted prepaid slots by descending sustainable rate; free and unmeasured candidates keep their slots, budgeted candidates swap only with each other, ties remain stable, and `why` names moved runtimes with rates/windows | automated | n | Pass |  |  |
| S5 | New budget migration is appended without changing prior migrations; snapshot and override writes upsert, reads round-trip, and clear removes the override | automated | n | Pass |  |  |
| S6 | Attempt conclusion captures and persists a non-null budget snapshot inside the existing once-only record path | automated | n | Pass |  |  |
| S7 | CLI table reports one row per subscription runtime and required columns; API runtimes appear as excluded; `--json` returns structured rows; no subscriptions exits 2 | automated | n | Pass |  |  |
| S8 | `--dry-run` does not write snapshots or overrides, including when previewing `--set`; valid `--set`/`--clear` persist only outside dry-run; malformed, non-positive, unknown and non-subscription overrides exit 2 without writes | automated | n | Pass |  |  |
| S9 | User runs `maestro balance-agents --dry-run` against seeded fixture state and judges the visible table's runtime, source, binding-window usage/reset, current share and proposed share | manual | y | Pass | Works |  |
| S10 | MCP `balance_agents` accepts matching options and returns the same JSON shape and computed results as CLI JSON for equivalent fixtures | automated | n | Pass |  |  |
| S11 | Test suite uses only fixture logs, temporary rollout/config/store data, fakes, and no real model CLI; full quiet suite passes | automated | n | Pass |  |  |
| S12 | Environment reads remain confined to `src/config/` and `src/runner/`; budget readers receive paths/env/codexHome as arguments | automated | n | Pass |  |  |
| S13 | `docs/setup.md` explains `balance-agents`, budget configuration, and how sustainable-rate balancing affects rotation | manual | n | Pass |  |  |

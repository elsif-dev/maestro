# QA Plan: balance-agents: rebalance runtime rotation by subscription token budget
**Status:** Approved
**Task:** T65 balance-agents: rebalance runtime rotation by subscription token budget (#65)
**PRD:** .maestro/docs/features/tasks/T65-balance-agents-rebalance-runtime/architecture.md@6f2f04ebc3b2121ffd0b04aa6be0425aa9bcde1b

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Budget source registry selects Claude, Codex, and generic configured sources; configured budgets produce a clamped rolling snapshot and remain extensible for a later runtime | AC1 | automated | n | `test/budget/sources.test.ts` (new) — configured source, registry selection and generic runtime cases |
| S2 | Claude reader parses the latest `rate_limit_event`; Codex reader finds the matching `rate_limits` record under a supplied temporary `codexHome`; missing, garbled, unmatched, and absent-home inputs return null; expired windows are stale | AC1 | automated | n | `test/budget/sources.test.ts` (new) — Claude/Codex fixture log and rollout cases; `test/budget/effective.test.ts` (new) — stale windows |
| S3 | Sustainable rate matches the worked grok/codex/claude example, chooses the minimum binding window, applies the 0.25h reset floor and override multiplier, and returns 0 during a rate-limit cooldown | AC3 | automated | n | `test/budget/effective.test.ts` (new) — worked rates, binding window, reset floor, override, cooldown |
| S4 | Rotation reorders only budgeted prepaid slots by descending sustainable rate; free and unmeasured candidates keep their slots, budgeted candidates swap only with each other, ties remain stable, and `why` names moved runtimes with rates/windows | AC3 | automated | n | `test/routing/rotate.test.ts` (existing; extend) — budget slot preservation and why clause |
| S5 | New budget migration is appended without changing prior migrations; snapshot and override writes upsert, reads round-trip, and clear removes the override | AC3 | automated | n | `test/store/migrations.test.ts` (existing; extend) and `test/store/sqlite.test.ts` (existing; extend) — budget migration and snapshot/override persistence |
| S6 | Attempt conclusion captures and persists a non-null budget snapshot inside the existing once-only record path | AC1 | automated | n | `test/dispatch/launch-wait.test.ts` (existing; extend) — capture at attempt conclusion and no duplicate capture |
| S7 | CLI table reports one row per subscription runtime and required columns; API runtimes appear as excluded; `--json` returns structured rows; no subscriptions exits 2 | AC4 | automated | n | `test/cli/cli.test.ts` (existing; extend) — table, JSON, excluded API and no-subscription cases |
| S8 | `--dry-run` does not write snapshots or overrides, including when previewing `--set`; valid `--set`/`--clear` persist only outside dry-run; malformed, non-positive, unknown and non-subscription overrides exit 2 without writes | AC4 | automated | n | `test/cli/cli.test.ts` (existing; extend) — dry-run immutability, override validation and persistence |
| S9 | User runs `maestro balance-agents --dry-run` against seeded fixture state and judges the visible table's runtime, source, binding-window usage/reset, current share and proposed share | AC4 | manual | y | `n/a (CLI)` — follow the Sign-off readiness steps |
| S10 | MCP `balance_agents` accepts matching options and returns the same JSON shape and computed results as CLI JSON for equivalent fixtures | AC5 | automated | n | `test/mcp/server.test.ts` (existing; extend) — balance_agents parity |
| S11 | Test suite uses only fixture logs, temporary rollout/config/store data, fakes, and no real model CLI; full quiet suite passes | AC6 | automated | n | `npm run test:quiet` — full suite; targeted `test/budget/sources.test.ts`, `test/budget/effective.test.ts`, `test/routing/rotate.test.ts`, `test/cli/cli.test.ts`, `test/mcp/server.test.ts` |
| S12 | Environment reads remain confined to `src/config/` and `src/runner/`; budget readers receive paths/env/codexHome as arguments | AC2 | automated | n | `test/config/load.test.ts` (existing; extend) and `test/budget/sources.test.ts` (new) — injected paths/config; source-boundary assertion |
| S13 | `docs/setup.md` explains `balance-agents`, budget configuration, and how sustainable-rate balancing affects rotation | AC7 | manual | n | Manual review of `docs/setup.md` against AC7; no existing test reads this documentation |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S9 | n/a (CLI) | Run the setup command below; run the printed `maestro balance-agents --dry-run` invocation; inspect the table and judge that each subscription row shows runtime, source, binding-window used percentage/reset, current share, and new share, with API runtimes identified as excluded. | none | Scratch config/store plus committed Claude and Codex fixture logs/rollout records |

### Seed data and fixtures

Use committed fixture logs for Claude `rate_limit_event` and Codex `event_msg`/`token_count`/`rate_limits`; tests copy rollout fixtures into a temporary `CODEX_HOME`-shaped directory. Seed a scratch config with Claude and Codex subscriptions, a configured budget runtime, an API runtime, and concluded attempts whose `log_path`/`session_id` point at those fixtures. Include missing and malformed fixture variants. The setup command below creates isolated scratch state and prints the exact CLI invocation; it must not call a model CLI or contact a provider.

### Accounts

None. All scenarios use fixture data and fakes; no provider login is needed.

### Flags and config

Use `maestro balance-agents --dry-run`; for automated preview coverage also pass `--set codex=2` and verify no store writes. Scratch config should define `billing.claude.mode: subscription`, `billing.codex.mode: subscription`, a generic subscription runtime with `budget: { tokens, window }`, and one API runtime. Exercise `--json`, valid `--set`/`--clear`, invalid values, and the no-subscription config in isolated CLI tests.

### Services

None. No ports, network services, MCP server process, or real model CLI are required; MCP parity is tested with an in-process fake context.

### Stubs and reset

Use node:test fakes for Store, Clock, Probe, CLI I/O and MCP context. Fixture files are immutable; tests copy Codex rollout files and create databases/configs beneath temporary directories. The manual dry-run reads seeded scratch state and is repeatable because dry-run must not persist refreshed snapshots or overrides. Re-run the setup command to recreate the scratch directory from fixtures.

### Setup command

`node scripts/qa-balance-agents.ts`

The plan's build tasks create this idempotent helper. It wipes and recreates only its own scratch project directory under the OS temp directory, writes `.maestro/config.yml`, seeds a store with concluded attempts pointing at fixture logs, copies a rollout fixture under `codexHome`, then prints the exact `cd <dir> && CODEX_HOME=<dir>/codex maestro balance-agents --dry-run` line. It never overwrites user data or invokes a model CLI.

## Risk areas

- Claude's `rate_limit_event` and Codex rollout schemas are provider-owned and may change; malformed or missing signals must fail open to `null` without breaking rotation.
- Reset timestamps close to `now` exercise the 0.25h floor; stale windows must not leave a runtime permanently constrained.
- The minimum across multiple windows and cooldown override must be identical in `balance()` and `rotate()`; divergent calculations can mislead users and change dispatch picks.
- Slot-preserving reordering protects free and unmeasured runtimes from crossing measured subscription slots; regressions can starve free tiers.
- `--dry-run --set` is a preview and must remain write-free; invalid overrides must fail before any persistence.
- Migration history is append-only, and no budget reader may introduce an environment read outside config/runner.

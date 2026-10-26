# Plan: balance-agents: rebalance runtime rotation by subscription token budget
**Status:** Approved
**Task:** T65 balance-agents: rebalance runtime rotation by subscription token budget (#65)
**PRD:** .maestro/docs/features/tasks/T65-balance-agents-rebalance-runtime/architecture.md@6f2f04ebc3b2121ffd0b04aa6be0425aa9bcde1b

## Global constraints

- Follow `AGENTS.md`: Node >=24.16, ESM, erasable TypeScript, `.ts` relative imports, no new dependencies, no real model CLI or cmux session in tests. Only `src/config/` and `src/runner/` may read `process.env`; budget readers receive environment, paths and time as arguments. Migrations are append-only `{ id, sql }` entries; never edit, reorder, remove or reuse an ID.
- Work test first. Task 1 writes all automated QA tests and immutable fixtures. They must compile and load, then fail for missing behavior; only minimal type stubs are allowed. Later workers make their assigned assertions pass without weakening them.
- Target files with `npm run test:file -- <files>` and finish with `npm run test:quiet`; read actual totals and failures. Never use bare `node --test`.
- Workers do not commit. The controller reviews each diff and commits per task with a `Task N:` subject and the required `AGENTS.md` trailers.
- `src/config/schema.ts` and `src/cli/main.ts` are also edited by parallel branch `feat/grok-build-runtime`. Keep changes to the budget schema and balance command minimal and local, and coordinate integration before final verification.
- Follow approved `architecture.md@6f2f04e` and `qa-plan.md@a8e5f47`. `BudgetSource.capture` degrades to `null` for absent or malformed telemetry. One `sustainableRate` drives rotation and the table. `--dry-run`, including `--dry-run --set`, never writes to the store. The QA plan restates issue #65's ACs; no UX document exists in this folder.

## Waves

- **Wave 1:** Task 1 alone. Verify expected failing output before implementation.
- **Wave 2:** Tasks 2, 3 and 4 in parallel: budget sources/rate, store and config have disjoint production files.
- **Wave 3:** Tasks 5, 6 and 7 in parallel after the Wave 2 interfaces: routing/launch, conclusion capture and balance/CLI/MCP have disjoint production files.
- **Wave 4:** Tasks 8 and 9 in parallel: isolated sign-off setup and documentation.
- **Wave 5:** Task 10 verifies the full suite; controller then runs manual S9 sign-off.

### Task 1. Write failing automated tests and fixtures

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/budget/sources.test.ts, test/budget/effective.test.ts, test/routing/rotate.test.ts, test/store/migrations.test.ts, test/store/sqlite.test.ts, test/dispatch/launch-wait.test.ts, test/cli/cli.test.ts, test/mcp/server.test.ts, test/config/load.test.ts, test/fixtures/budget/
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S10, S11, S12

Write every automated case in the QA plan: source selection, telemetry parsing and malformed inputs; rolling and stale windows; worked sustainable rates, binding window, reset floor, override and cooldown; slot-preserving rotation; migration/store round trips; once-only conclusion capture; table/JSON/validation/dry-run; MCP parity; config path injection and environment boundary. Fixtures under `test/fixtures/budget/` include a Claude log with `rate_limit_event` lines, a Codex rollout JSONL with the real `event_msg` / `token_count` / `rate_limits` shape, and garbled and empty variants. Copy mutable fixtures into OS temp directories. Use minimal compile/load stubs only where necessary. Run targeted tests and record that failures arise from missing behavior, not syntax, imports or fixture errors. S11 is complete after Task 10's full run.

### Task 2. Implement budget sources and sustainable rate

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/budget/source.ts, src/budget/sources/claude.ts, src/budget/sources/codex.ts, src/budget/sources/configured.ts, src/budget/registry.ts, src/budget/effective.ts
**Covers:** S1, S2, S3, S12

Define the source, snapshot and window interfaces and uniform duration parser. Read the latest usable Claude event and matching Codex rollout record using injected paths. Return `null` for absent, garbled or unmatched telemetry. Compute a clamped configured rolling token window with `resetsAt: null`. Implement one sustainable-rate function with stale-window filtering, minimum binding rate, 0.25h reset floor, override multiplier and cooldown. No environment reads in `src/budget/`. Make source/effective tests pass.

### Task 3. Add budget persistence and recent picks

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts
**Covers:** S5, S7

Append one migration for latest-wins `budget_snapshots` and `budget_overrides`. Add `Store.budget` snapshot/override reads, upserts and clear, plus `recentPicks(runtimes, limit)` over concluded attempts ordered by launch time. Preserve all earlier migrations. Make store tests pass with temporary databases.

### Task 4. Accept configured budgets and resolve Codex home

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/config/schema.ts, src/config/load.ts
**Covers:** S1, S12

Add optional `billing.<runtime>.budget` with positive tokens and `5h` or `7d` window. Resolve optional `codexHome` once in config loading from `CODEX_HOME` or the home-directory default; keep hand-built config fixtures valid. Keep schema edits local to avoid conflict with the Grok branch. Make config tests pass.

### Task 5. Pass budgets into routing and preserve prepaid slots

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 2, 3, 4
**Files:** src/routing/rotate.ts, src/routing/pick.ts, src/dispatch/launch.ts
**Covers:** S3, S4

Read snapshots and overrides in launch beside usage and pass optional `PickOpts.budgets` and `now` to rotation. Preserve prepaid/API split and load-order pass; re-sort only positions occupied by measured subscription runtimes by descending sustainable rate. Keep free/unmeasured positions and stable ties. Add `why` for actual movement with rates and binding windows. Share the existing cooldown definition; keep store access out of `pick` and `rotate`. Make routing tests pass.

### Task 6. Capture a snapshot at attempt conclusion

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 2, 3, 4
**Files:** src/dispatch/wait.ts
**Covers:** S2, S6

Inside the existing once-only concluded-attempt record guard, call the runtime budget source with store, attempt environment, configured Codex home and clock time. Persist non-null snapshots; missing/malformed telemetry must not block recording or cause duplicate capture. Make conclusion tests pass.

### Task 7. Implement balance computation, CLI and MCP tool

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 2, 3, 4
**Files:** src/budget/balance.ts, src/budget/table.ts, src/cli/main.ts, src/cli/args.ts, src/mcp/tools.ts
**Covers:** S3, S7, S8, S10

Use shared sustainable rate for one row per subscription runtime, binding window, recent-pick current share and proposed measured-runtime share; list API/free runtimes as excluded. Refresh sources on demand. Implement repeatable `--set`/`--clear`, dry-run preview with no writes, JSON/table output, usage errors for invalid overrides or no subscriptions, and `balance_agents` returning the same computed JSON. Keep `src/cli/main.ts` edits local. Make CLI and MCP tests pass.

### Task 8. Build isolated manual sign-off setup

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 1, 2, 3, 4, 7
**Files:** scripts/qa-balance-agents.ts
**Covers:** S9

Create `node scripts/qa-balance-agents.ts`. It wipes and recreates only its own OS temp directory, seeds scratch config/store with Claude, Codex, a configured subscription runtime and an API runtime, concluded attempts, committed log fixtures and a temporary `CODEX_HOME` rollout. Print the exact `cd ... && CODEX_HOME=... maestro balance-agents --dry-run` invocation. It must be idempotent and call no provider or model CLI. Run it and confirm the printed invocation reaches the table; the controller judges S9.

### Task 9. Document balance-agents and budget configuration

**Role:** tech-writer
**Tier:** pool
**Wave:** 4
**Depends on:** 2, 4, 5, 7
**Files:** docs/setup.md
**Covers:** S13

Explain CLI and MCP use, `billing.<runtime>.budget`, Claude/Codex and generic sources, the binding window and sustainable rate, cooldown, slot-preserving rotation, dry-run/override behavior and absent/stale telemetry. Include the architecture's worked example and review against AC7.

### Task 10. Verify integrated automated suite and coverage

**Role:** qa
**Tier:** pool
**Wave:** 5
**Depends on:** 1, 2, 3, 4, 5, 6, 7, 8, 9
**Files:** none
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S10, S11, S12

Run targeted tests with `npm run test:file -- <files>` and the full suite once with `npm run test:quiet`; read totals and failures. Confirm fixture/temp/fake isolation, no real model CLI or cmux, the `process.env` boundary and append-only migration history. Report any failures to the controller for the owning task to fix, without weakening assertions. S9 and S13 remain manual reviews.

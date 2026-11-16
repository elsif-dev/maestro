# QA Plan: Audit on feature stage and status
**Status:** Approved
**Feature:** F6 Audit on feature stage and status (#267)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | A run cwd inside a canonical feature worktree resolves through `refFor`; a plain repository cwd (or unresolved non-feature cwd) adds no audit. Feature-stage preserves its existing resolution behavior for a non-feature cwd. | F6 AC1 | automated | n | `test/dispatch/status.test.ts` — feature cwd attribution and plain repository cwd; `test/feature/surface.test.ts` — feature stage ref resolution |
| S2 | Feature-stage projects approved, blocked with escalation, failed-round, human-verdict, and same-runtime evidence with the required findings, objection, verdict, round number, escalation and human fields; failed evidence stays failed and human verdict takes precedence. | F6 AC2 | automated | y | `test/feature/audit.test.ts` — approved, blocked/escalated, failed, human precedence, same-runtime and event order; `test/feature/surface.test.ts` — complete stage audit response |
| S3 | With no reportable F2 records, feature-stage JSON is byte-for-byte the existing envelope: no `audit`, `null`, or empty placeholder is added. | F6 AC4 | automated | y | `test/feature/surface.test.ts` — no-record response serialization unchanged |
| S4 | Unfiltered status with two audited feature worktrees and a non-feature run emits one top-level audit per feature in first-seen run order; repeated runs for one feature do not duplicate it and the non-feature run is omitted. | F6 AC3 | automated | y | `test/dispatch/status.test.ts` — unfiltered two-feature deduplication, ordering and non-feature cwd |
| S5 | Filtered status and `--active` retain the array response and attach audit only to the first returned row for each feature; sibling rows and non-feature rows have no audit. | F6 AC3 | automated | y | `test/dispatch/status.test.ts` — ids and active first-row-only audit placement |
| S6 | When no feature has reportable records, filtered and unfiltered status output is byte-for-byte unchanged, including all existing row, machine and throughput fields. | F6 AC4 | automated | y | `test/dispatch/status.test.ts` — no-record status serialization and existing fields |
| S7 | The structured audit's normalized outcomes, same-runtime evidence and event ordering match `renderGateAudit` for the same stored events. | F6 AC2 | automated | n | `test/feature/audit.test.ts` — projection and `renderGateAudit` parity |
| S8 | CLI and MCP feature-stage callers await the same enriched response and preserve the existing envelope; CLI and MCP status callers await async status, while unknown run IDs continue to reject with the existing error. | F6 | automated | y | `test/feature/surface.test.ts` — CLI/MCP feature-stage parity; CLI/MCP status surface tests — status adapter awaits; `test/dispatch/status.test.ts` — async result and unknown-run rejection |

## Risk areas

- **Resolution and attribution:** Attribute status audits only through each returned run's `cwd` and `refFor`; never infer a feature from tags, controller cwd, or row text. Issue-numbered branches that `refFor` does not recognize remain without an audit.
- **Projection fidelity:** Preserve the F2 event tuple identity, gate/round order, approved mapping, failed-round omissions, same-runtime boolean, escalation fields, and human-verdict precedence. A failed round must never read as approved.
- **Compatibility:** No-record stage and status responses must serialize exactly as before. Existing status rows, machine state, throughput, lease/report/task calculations and unknown-run errors must remain intact after `status` becomes asynchronous.
- **Deduplication and placement:** Unfiltered output has one audit per feature in first-seen run order; filtered output attaches it only to the first row for that feature. Multiple runs or worktree paths resolving to the same feature key must not leak or repeat evidence.
- **Store failures:** Explicit feature-stage audit-store failures remain visible; optional status enrichment failures preserve base status and must not emit partial or misleading audit data.
- **Shared rendering derivation:** Refactoring event normalization must keep structured projection and generated Markdown audit outcomes aligned, including same-runtime and escalation wording.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S2 | CLI command context | Run `maestro feature stage <seeded-feature-ref>` and inspect JSON for the approved, blocked/escalated, failed, human-verdict, and same-runtime examples. Confirm failed remains failed, human verdict is current, rounds stay ordered, and no critic-only fields appear on failure. | none | Seeded F2 gate events: approved round, blocked rounds plus escalation, failed round, human verdict, and same-runtime mark |
| S3 | CLI command context | Run `maestro feature stage <seeded-no-record-feature-ref>` and compare the serialized response with the baseline fixture byte-for-byte; confirm the `audit` key is absent. | none | Seeded feature with no reportable F2 records and captured baseline stage JSON |
| S4 | CLI command context | Run unfiltered `maestro status`; confirm the two feature audits appear once each in first-seen order and the ordinary repository run contributes none. | none | Two seeded feature worktrees, two runs per feature, one non-feature run, and F2 gate events |
| S5 | CLI command context | Run `maestro status <run-id>...` with sibling runs and `maestro status --active`; confirm each response is an array and only the first returned row for each feature has `audit`. | none | Seeded active and selected runs in two feature worktrees, with gate events |
| S6 | CLI command context | Run `maestro status` and filtered/active status against the no-record store; compare each serialized response with its baseline fixture byte-for-byte and confirm there are no new audit keys. | none | Seeded no-record feature and captured baseline status JSON |
| S8 | CLI and MCP command context | Invoke `feature stage` and `status` through CLI and MCP; confirm both await and return equivalent enriched JSON. Request an unknown run ID and confirm the existing error is preserved. | none | Seeded feature/run records and the MCP test harness |

### Seed data and fixtures

During build, add an idempotent `signoff-seed.sh` in this feature folder. It creates a disposable canonical-branch feature worktree such as `feat/agent-gates-mockup-ux-f6-audit-on-feature-stage-and-status` (or an isolated temporary git repository), an isolated temporary SQLite store at the store-path environment variable used by the application, and fake run/attempt records for two features plus a plain-repository cwd. Seed F2 `gate_events` using `test/helpers/gate.ts` and `test/fixtures/gate-verdict.json`: an approved round with findings and a same-runtime mark; a blocked multi-round gate with escalation; a failed round; and a human verdict. Include a no-record feature/store case and capture baseline stage/status JSON for byte comparisons. Delete only the disposable worktrees and temporary store on reset; do not touch the user's shared store or lease database.

### Accounts

No accounts or external login. Login is `none` for every scenario.

### Flags and config

No feature flag or new configuration is required for audit projection. Use existing project configuration needed to resolve canonical feature worktrees; no model runtime configuration is used.

### Services

No services, browser, or ports are required. Sign-off URLs are CLI command contexts; no `maestro ports` lookup is needed.

### Stubs and reset

Use fake run records, attempts, and F2 gate events only. Never call a real model CLI, cmux/herdr session, or GitHub. Reset by running the seed script with `--reset`, which removes only the disposable feature worktrees and temporary SQLite store; alternatively use a fresh temporary repository/store per run.

### Setup command

`bash .maestro/docs/features/agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status/signoff-seed.sh`

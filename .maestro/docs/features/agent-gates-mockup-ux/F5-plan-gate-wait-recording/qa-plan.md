# QA Plan: Plan-gate wait recording
**Status:** Approved
**Feature:** F5 Plan-gate wait recording (#266)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@d1dba1a

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Submitting each listed `hld`, `qa-plan`, and `plan` revision records one `gate_start` at the injected submission time before critic reservation. Re-submitting the same hash preserves the first time; close and reopen the SQLite store (and reconstruct the service) to prove it survives restart. `gate-ask` and the critic path use the same event identity and payload, so either order is idempotent. | AC1 | automated | n | `test/feature/gate.test.ts`; `test/feature/surface.test.ts` — gate start before reservation, same-hash idempotency, store reopen, and gate-ask/critic-path parity |
| S2 | A successful critic approval records `gate_wait` with cohort `critic-approved`, `ready_at` from `gate_start`, `approval_commit` equal to the approval commit, and `wait_ms` equal to commit committer time minus submission time. Use a fake Clock and temporary git repository with controlled `GIT_COMMITTER_DATE`. | AC2 | automated | n | `test/feature/approve.test.ts` — critic-approved wait uses gate start and approval commit time |
| S3 | After critic escalation, a human approval records cohort `escalated`; if the person requests changes after escalation and later approves a revised document, the final row remains `escalated`, uses the original gate start and final approval commit, and computes the elapsed wait. | AC2 | automated | n | `test/feature/approve.test.ts` — escalation and changes-requested loop retain escalated cohort |
| S4 | A human-path approval after `gate-ask` records cohort `human-path` with the ask's gate-start time. A pre-opt-in human approval with a ready-form commit but no `gate_start` is also recorded as `human-path`, using the earlier of ready commit and gate-start timestamps that exist; include cases where each source is earlier and where no gate-start exists. | AC3 | automated | n | `test/feature/approve.test.ts`; `test/feature/pre-opt-in.test.ts` — human and pre-opt-in wait cohorts and earliest-ready source |
| S5 | An ordinary non-pre-opt-in approval with neither `gate_start` nor other ready evidence creates no `gate_wait`; audit read-back has no `wait` property, `null`, or zero placeholder. | AC4 | automated | n | `test/feature/approve.test.ts`; `test/feature/audit.test.ts` — no evidence omits wait entirely |
| S6 | Read `featureAudit` after recording critic-approved, escalated, and human-path rows: `gates[].wait` returns the cohort, ISO `ready_at`, `ready_source`, approval commit and time, and exact `wait_ms` for the current revision hash. A different current hash or absent row has no `wait` property. | AC5 | automated | n | `test/feature/audit.test.ts` — gate wait projection and omission for unmatched revision |
| S7 | Re-approving an unchanged already-Approved document is idempotent: it creates no second `gate_wait`, preserves the original approval commit and wait, and does not need a new commit timestamp. Approving a subsequently revised and re-gated hash writes a second row without changing the first. | F5 | automated | n | `test/feature/approve.test.ts` — repeated approval and revised-hash wait records |
| S8 | If post-commit timestamp lookup or event append fails, approval still succeeds and the caller receives the unchanged approval result; retrying an already-Approved document can fill a previously missing row. If the optional store cannot be opened for an unlisted stage, approval still succeeds and audit reports no wait. | F5 | automated | n | `test/feature/approve.test.ts`; `test/feature/surface.test.ts` — post-commit failures and unavailable optional store preserve approval |
| S9 | The shared `critic-gate.md` prose directs the controller to call `gate-ask` immediately before the human approval ask, including the unlisted fallback, while already-gated paths safely repeat it. The MCP `feature_gate_ask` and CLI `feature gate-ask DOC [--json]` accept valid feature gate docs and return equivalent recorded/idempotent results; paths outside the feature's `hld`, `qa-plan`, or `plan` are refused. | F5 | automated | n | `test/skills/critic-gate-prompts.test.ts`; `test/feature/surface.test.ts` — ask ordering, MCP/CLI parity, validation, and idempotency |

## Risk areas

- **Timestamp source and arithmetic:** use the approval commit's committer time, not wall-clock time or author time; test exact milliseconds with controlled dates and an injected Clock.
- **Durable event identity:** `gate-ask` and critic submission must share the same `gate_start` key and payload. Re-submission must never move the original timestamp, including across store reopen.
- **Cohort derivation:** escalation followed by changes requested and later human approval must remain escalated; the never-critic human path and F12 pre-opt-in path must be distinguished from it.
- **Historical ready time:** pre-opt-in uses F12's persisted classification evidence and the earlier available ready-commit/gate-start time, including the amended case with no `gate_start`; it must not reclassify from current files.
- **Omission and optional failures:** no ready evidence means no row and no placeholder. Post-commit git/store failures and optional store-open failure for an unlisted approval must not turn a successful approval into a failure.
- **Per-revision idempotency:** same-hash re-approval preserves one row, while a newly approved hash receives its own row and leaves prior history intact.
- **Read-back shape:** `featureAudit` exposes only a valid wait for the gate's current hash and leaves existing audit fields unchanged.
- **Prompt and surface coverage:** prompt checks should assert `gate-ask` occurs directly before the ask, while surface tests cover both MCP and CLI validation and response parity.

### Seed data and fixtures

No external seed records. Tests use `test/helpers/gate.ts`, temporary Git repositories, controlled `GIT_COMMITTER_DATE`, a fake Clock, disposable SQLite store fixtures, and stubbed author/reviewer runs. Prepare listed critic-approved, escalated, escalated-then-changes-requested-then-approved, unlisted human-path, pre-opt-in ready-commit, no-evidence, store-unavailable, and revised-hash fixtures. Never invoke a real model CLI or cmux/herdr session.

### Accounts

None; all scenarios use local fixtures.

### Flags and config

Use `workflow.auto_approve: [hld, qa-plan, plan]` for critic and listed human-verdict cohorts. Omit the stage from `auto_approve` for the unlisted `gate-ask` human path. The pre-opt-in fixture uses F12's historical config and ready-form commit evidence. No external feature flags.

### Services

No browser service, external service, or port assignment is required. CLI and MCP surfaces are exercised in the automated surface test harness.

### Stubs and reset

Stub author/reviewer dispatch and inject the Clock; do not call real model CLIs or cmux/herdr. Each test owns a fresh temporary Git repository, SQLite store, config and documents, and removes them after completion. Reopen the isolated store for persistence coverage; never use `~/.maestro/leases.db`.

### Setup command

`npm install`

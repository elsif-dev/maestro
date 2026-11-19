# QA Plan: Plan-gate wait recording
**Status:** Approved
**Feature:** F5 Plan-gate wait recording (#266)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@d1dba1a

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Submitting each listed `hld`, `qa-plan`, and `plan` revision records one `gate_start` at the injected submission time before critic reservation. Re-submitting the same hash preserves the first time; close and reopen the SQLite store (and reconstruct the service) to prove it survives restart. `gate-ask` and the critic path use the same event identity and payload, so either order is idempotent. | AC1 | automated | n | `test/feature/gate.test.ts`; `test/feature/surface.test.ts` — gate start before reservation, same-hash idempotency, store reopen, and gate-ask/critic-path parity |
| S2 | For the approved hash, derive cohort from raw hash-matched records in this exact first-match precedence: (1) an approving critic round with no approving human verdict → `critic-approved`; (2) an approving human verdict plus an escalation after the episode boundary → `escalated`; (3) a pre-opt-in approving human verdict → `human-path` with its persisted ready time; (4) another approving human verdict → `human-path`; (5) no approving round/verdict but a same-hash `gate_start` → `human-path` for unlisted direct approval. With a fake Clock and controlled commit dates, verify the selected record's ready time and approval commit time. | AC2 | automated | n | `test/feature/approve.test.ts` — five-rule cohort precedence and hash-scoped evidence |
| S3 | On an escalated human approval, use the approved revision's own `gate_start.at` for `ready_at`, even after changes were requested and the document revised; do not reuse an earlier revision's start. The wait ends at the final approval commit's committer time. | AC2 | automated | n | `test/feature/approve.test.ts` — escalated approval uses current approved hash gate start |
| S4 | A pre-opt-in approval uses F12's persisted ready timestamp: the earlier of the ready-form commit and this approved hash's `gate_start` when both exist, or the ready-form commit when no same-hash start exists. Verify `ready_source` reflects which timestamp won. | AC3 | automated | n | `test/feature/approve.test.ts`; `test/feature/pre-opt-in.test.ts` — pre-opt-in ready source and time selection |
| S5 | An approval with no matching rule and no ready evidence appends no `gate_wait`; `featureAudit` omits the top-level `waits` key when there are no wait rows, and never represents omission as `null` or zero. | AC4 | automated | n | `test/feature/approve.test.ts`; `test/feature/audit.test.ts` — no evidence omits wait record and projection |
| S6 | `featureAudit().waits[]` contains one entry per gate from that gate's latest `gate_wait` row, including the full cohort, hash, ready/approval timestamps and sources, commit, and `wait_ms`; older rows are not listed. An unlisted human-path gate appears in `waits[]` even though it is absent from `gates[]`. Assert `gates[]` and existing F6/F7/F8 Markdown/JSON output remain unchanged. | AC5 | automated | n | `test/feature/audit.test.ts`; `test/feature/stage.test.ts`; `test/feature/status.test.ts` — latest waits projection, unlisted gate, and unchanged existing projections |
| S7 | Re-approving an unchanged already-Approved document is idempotent: no second `gate_wait` is appended. After a later revision is approved, a second row is stored, but `featureAudit().waits[]` shows only that latest row for the gate. | F5 | automated | n | `test/feature/approve.test.ts`; `test/feature/audit.test.ts` — same-hash idempotency and latest-row projection |
| S8 | Regression: escalate and human-approve revision A, then revise to B and cleanly approve B through the critic. B is `critic-approved` from B's own `gate_start`; A's escalation and human verdict do not leak into B's cohort. | F5 | automated | n | `test/feature/approve.test.ts` — prior escalated approval does not taint clean critic approval at new hash |
| S9 | Regression: escalate at A, request changes, revise to B, then human-approve B without a clean approving critic round for B. B remains `escalated` because its episode is still open; its `ready_at` is B's own `gate_start`. | F5 | automated | n | `test/feature/approve.test.ts` — escalation remains in open episode across requested revision |
| S10 | Regression: approve A after escalation but force its `gate_wait` append to fail; revise to B and cleanly approve B. The approving round for different hash A still establishes the episode boundary, so B is `critic-approved` from B's own `gate_start` even though A has no wait row. | F5 | automated | n | `test/feature/approve.test.ts` — approval event closes episode when prior gate_wait write failed |
| S11 | Regression: for a genuinely unlisted stage, call `gate-ask` then approve directly without `feature gate-verdict` (no human-verdict event). With only a same-hash `gate_start`, record `human-path` and use that hash's start time. | AC2 | automated | n | `test/feature/approve.test.ts`; `test/feature/surface.test.ts` — unlisted direct approval cohort |
| S12 | If post-commit timestamp lookup or event append fails, approval still succeeds with the unchanged result; a later retry can fill a missing wait row. If the optional store cannot open for an unlisted stage, approval still succeeds and no wait is projected. | F5 | automated | n | `test/feature/approve.test.ts`; `test/feature/surface.test.ts` — post-commit and optional store failures preserve approval |
| S13 | The shared `critic-gate.md` prose calls `gate-ask` immediately before each human ask, including the unlisted fallback; repeating it on already-gated paths is safe. MCP `feature_gate_ask` and CLI `feature gate-ask DOC [--json]` accept valid gate documents, return equivalent recorded/idempotent results, and refuse paths outside the feature's `hld`, `qa-plan`, or `plan`. | F5 | automated | n | `test/skills/critic-gate-prompts.test.ts`; `test/feature/surface.test.ts` — ask ordering, MCP/CLI parity, path validation, and idempotency |

## Risk areas

- **Timestamp source and arithmetic:** use the approval commit's committer time, not wall-clock time or author time; test exact milliseconds with controlled dates and an injected Clock.
- **Durable event identity:** `gate-ask` and critic submission must share the same `gate_start` key and payload. Re-submission must never move the original timestamp, including across store reopen.
- **Hash scoping and precedence:** derive cohort from raw records for the approved hash using the five ordered rules; never use whole-history folded audit scalars. An approving round/verdict for a different hash closes the episode even when that hash's `gate_wait` append failed.
- **Episode and ready time:** escalation carries through a requested revision only while its episode remains open. For every non-pre-opt-in cohort, `ready_at` is the approved hash's own `gate_start`; only pre-opt-in uses F12's persisted earlier ready evidence.
- **Omission and optional failures:** no ready evidence means no row and no placeholder. Post-commit git/store failures and optional store-open failure for an unlisted approval must not turn a successful approval into a failure.
- **Per-revision idempotency:** same-hash re-approval preserves one row, while a newly approved hash receives its own row and leaves prior history intact.
- **Read-back shape:** `featureAudit().waits[]` has one latest row per gate, independent of `gates[]` reportability; absent waits are omitted, and `gates[]` plus F6/F7/F8 rendered output stay unchanged.
- **Prompt and surface coverage:** prompt checks should assert `gate-ask` occurs directly before the ask, while surface tests cover both MCP and CLI validation and response parity.

### Seed data and fixtures

No external seed records. Tests use `test/helpers/gate.ts`, temporary Git repositories, controlled `GIT_COMMITTER_DATE`, a fake Clock, disposable SQLite store fixtures, and stubbed author/reviewer runs. Prepare critic-approved, escalation/human approval, requested-change revisions, old-hash approval followed by clean B approval, a failed old `gate_wait` append, unlisted direct approval with only `gate_start`, pre-opt-in ready-commit, no-evidence, store-unavailable, and multiple-revision/latest-row fixtures. Never invoke a real model CLI or cmux/herdr session.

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

# QA Plan: Verdict record and round engine
**Status:** Approved
**Feature:** F2 Verdict record and round engine (#263)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | An unlisted stage follows the existing check, Approved stamp, and commit path without gate dispatch. | F2 AC1 | automated | y | `test/feature/approve.test.ts` — unlisted stage approval remains unchanged |
| S2 | A listed stage dispatches `reviewer` with `reviews: <author-run>`; placement prefers another runtime when available. | F2 AC2 | automated | n | `test/feature/gate.test.ts` — critic role, tag, and runtime preference |
| S3 | Same-runtime fallback still runs and records `same_runtime: true` plus readable “same runtime”; another runtime records false. | F2 AC3 | automated | y | `test/feature/gate.test.ts` — same and different runtime evidence and audit |
| S4 | Correctness, missing requirement, untestable plan, and PRD/HLD contradiction blockers each block; nit and an unsupported blocking reason do not block. A blocking flag with absent/invalid reason is incomplete and retries. | F2 AC5 | automated | n | `test/feature/gate.test.ts` — blocking reason matrix, nit, unsupported reason, and incomplete retry |
| S5 | A complete unblocked verdict with strongest objection approves; omission of objection or findings is malformed. | F2 AC6 | automated | y | `test/feature/gate.test.ts` — approval objection required and malformed response |
| S6 | One round stores critic run id, revision hash, findings and flags/reasons, objection, runtime flag, and round number; an author edit records old/new hashes and author-revised event. | F2 AC7 | automated | n | `test/feature/gate.test.ts` — round record and author revision events |
| S7 | Revision hash is stable across audit and Status edits, changes for other prose edits, and refuses ambiguous audit markers or missing/multiple Status headers. | F2 AC8 | automated | n | `test/feature/gate.test.ts` — hash exclusions, prose invalidation, and malformed document refusal |
| S8 | Launch failure, timeout, malformed payload, missing findings/objection, and invalid blocking reason each get one retry; successful retry is the round and a second failure records one failed round. | F2 AC9 | automated | n | `test/feature/gate.test.ts` — retry matrix and failed round |
| S9 | Stored round count increments once per revision, approval ends the loop, the three-round cap escalates, and restart resumes from persisted count. | F2 AC10 | automated | n | `test/feature/gate.test.ts` — round cap, approval stop, and restart replay |
| S10 | Escalation includes author and critic positions, open blocking findings, and strongest objection, and dispatches no judge. | F2 AC11 | automated | y | `test/feature/gate.test.ts` — escalation summary without judge |
| S11 | A human change request persists the human path across document revision and restart; no subsequent critic is launched before human approval. | F2 AC12 | automated | y | `test/feature/gate.test.ts` — human change request restart path |
| S12 | Matching critic approval or eligible matching human verdict permits `feature approve`; stale, missing, ineligible, and hand-edited evidence refuses without approving. | F2 AC13 | automated | y | `test/feature/approve.test.ts` — critic/human eligibility, stale and missing evidence, and hand edit refusal |
| S13 | Audit writes stay inside the marker pair, retain existing feature-check sections, recover from a stored event, and commit with approval so `changedSinceApproval` is false. | F2 AC15 | automated | y | `test/feature/gate.test.ts` — audit rebuild and scoped render; `test/feature/approve.test.ts` — atomic audit/status approval |
| S14 | Gate-event storage survives reopening an isolated SQLite store and the new migration is appended without modifying earlier migration entries. | F2 AC16 | automated | n | `test/store/migrations.test.ts` — append-only gate migration; `test/store/sqlite.test.ts` — gate events survive reopen |
| S15 | Repeated gate calls do not duplicate events or launches; a crash after reservation recovers the existing launch by `gate_attempt` tag. | F2 | automated | n | `test/feature/gate.test.ts` — idempotent replay and duplicate-launch recovery |
| S16 | Editing reviewable prose while a critic is running stores its result against the dispatched revision, returns resubmit with both hashes, and cannot approve the changed document. | F2 | automated | n | `test/feature/gate.test.ts` — document changed during review |
| S17 | CLI and MCP gate surfaces return equivalent success envelopes and stable error codes/fields for unlisted, malformed, stale, and missing-evidence cases. | F2 | automated | y | `test/feature/surface.test.ts` — CLI and MCP envelope/error parity |

## Risk areas

- Gate reservation and dispatch are separate operations; a controller crash must recover by the stable `gate_attempt` tag without a duplicate critic.
- SQLite records are authoritative while the Markdown audit is a projection; audit-write failure must be repaired from events and must never authorize approval by itself.
- Missing runtime evidence, malformed verdicts, and unsupported blocking reasons must fail closed through the single retry and then a failed round.
- Concurrent controllers must not exceed three rounds, approve stale hashes, or overwrite a human-path decision.
- Approval must commit the refreshed audit and Status stamp together, preserving `changedSinceApproval` behavior.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S1 | CLI | Approve an unlisted stage fixture and confirm check, Approved stamp, and commit follow the existing path. | none | Disposable unlisted stage feature |
| S3 | CLI | Run the same-runtime fixture and inspect the verdict output and generated stage audit for `same runtime`; repeat with a different-runtime fixture and confirm the flag is false. | none | Disposable listed plan feature; fake author and reviewer runs |
| S5 | CLI | Run a complete approval fixture and inspect the strongest objection in the output and audit. | none | Disposable listed plan feature; fake reviewer approval report |
| S10 | CLI | Drive three blocking rounds; inspect the escalation output for both positions, open blockers, and strongest objection, and confirm no judge run exists. | none | Disposable listed plan feature; fake reviewer blocker fixtures |
| S11 | CLI | Record `changes-requested`, revise the document, restart the controller, and confirm the next action returns to the person without launching a critic. | none | Disposable listed plan feature; persisted isolated gate store |
| S12 | CLI | Approve a matching critic verdict; then try a stale and hand-edited revision and confirm each refusal leaves Status unapproved. | none | Disposable listed plan feature; complete, stale, and hand-edit fixtures |
| S13 | CLI | Inspect the source and rendered stage audit, confirm only the marker block changed, approve, then check that the audit and Approved stamp are committed together. | none | Disposable listed plan feature; isolated git repository |
| S17 | CLI | Compare a gate success and representative refusal in CLI and MCP; confirm the same action envelope/error code and copyable labels. | none | Fake runtime; MCP test harness |

### Seed data and fixtures

Create a disposable feature worktree with valid Draft `architecture.md`, `qa-plan.md`, and `plan.md`; configure `workflow.auto_approve: [plan]`. Use fake author runs with known runtime evidence and fake reviewer reports for approval, each blocking reason, nit, malformed payload, timeout, and retry outcomes. Use temp git repositories (`test/helpers/git.ts` and `test/helpers/tmp.ts`), isolated SQLite stores and temporary `MAESTRO_HOME`; do not touch `~/.maestro/leases.db`.

### Accounts

None. All scenarios use local fixtures and fake runtimes.

### Flags and config

Set `workflow.auto_approve: [hld, qa-plan, plan]` for listed-gate cases. Omit the key or use `[]` for the unlisted behavior case. No external feature flags.

### Services

No services, browser, or ports are required. Sign-off URLs are CLI flows (`URL: CLI`); use the disposable worktree's CLI and MCP test harness.

### Stubs and reset

Use fake runtime adapters and fixture reviewer reports only; never launch a real model CLI or cmux/herdr session. Each scenario gets a fresh temp repository, isolated SQLite database, and temp `MAESTRO_HOME`; delete those temporary directories after the run.

### Setup command

`npm run test:file -- test/feature/gate.test.ts test/feature/approve.test.ts test/feature/surface.test.ts test/store/migrations.test.ts test/store/sqlite.test.ts`

# QA Plan: Audit in session wrapup
**Status:** Approved
**Feature:** F7 Audit in session wrapup (#268)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Finalize captures every prepared path's feature ref and F2 audit before the first cleanup/removal action; a summary still renders the captured audit after its worktree has been removed, including the escalation summary. | F7 | automated | y | `test/session/wrapup.test.ts` — capture barrier precedes removal and removed worktree escalation summary uses persisted capture |
| S2 | With no reportable F2 record, summary bytes exactly match `buildSummary`'s pre-audit output, with no heading or blank-line change. | AC3 | automated | y | `test/session/wrapup.test.ts` — no-record summary byte identity |
| S3 | Two features render under their exact feature refs without cross-attribution; multiple prepared worktrees resolving to one feature render that feature once. | AC4 | automated | y | `test/session/wrapup.test.ts` — distinct feature attribution and duplicate feature-key deduplication |
| S4 | A cursor resume and retry reuse completed captures, reconcile a committed capture whose step completion was interrupted, and never remove worktrees before the full capture barrier; a later prepare sequence cannot reuse earlier captures. | F7 | automated | n | `test/session/wrapup.test.ts` — cursor/retry idempotence, capture reconciliation, and prepare-sequence isolation |
| S5 | Branch resolution is attempted first, then an issue-numbered prepared row uses its issue ref through a fake tracker; a row unresolved by both paths completes as no-prose resolution failure. | F7 | automated | n | `test/session/wrapup.test.ts` — issue fallback and unresolved ref capture |
| S6 | Untrusted finding, objection, reason, author/critic position, and feature key text is flattened and Markdown-escaped so embedded headings or list markers remain literal. | F7 | automated | y | `test/session/wrapup.test.ts` — Markdown escaping and newline flattening of captured audit text |
| S7 | The append-only migration adds capture storage without changing, reordering, or reusing prior migration entries; existing session records remain readable. | F7 | automated | n | `test/store/migrations.test.ts` — session audit capture migration is appended and preserves prior migrations |
| S8 | Kickoff's prepare/finalize/summary call chain exercises capture, including the empty prepared-set path, and writes the expected summary without requiring a live model CLI or cmux/herdr session. | F7 | automated | n | `test/session/kickoff.test.ts` — kickoff wrapup capture chain |

## Risk areas

- **Capture ordering and durability:** A terminal capture row must exist for every path before any stop, close, commit, or remove action. Store/projection errors and corrupt audit JSON must stop cleanup or summary writing rather than produce a partial audit.
- **Retry and sequence isolation:** Capture step names and reads must include `prepareSeq`; cursor resumes must still enforce the whole barrier, reconcile durable rows, and preserve a snapshot if gate events later change.
- **Attribution and deduplication:** Use only the resolved F6 feature key. Do not use worktree path, issue title, branch text, or current live lookup as audit identity. Select the first path-ordered capture for duplicate feature keys.
- **Compatibility:** No-audit summaries must remain byte-identical, including existing tracker/PR fallback lines and blank lines. Unresolved refs, non-feature refs, and no-record features add no prose.
- **Projection and rendering:** Preserve F6 gate/round ordering, verdicts, same-runtime evidence, findings, and escalation details. Flatten and escape untrusted text before adding Markdown structure.
- **Migration and kickoff:** Preserve prior append-only migration history and verify both ordinary finalize and kickoff's empty/non-empty call paths.
- **Fake boundaries:** Use fake git, mux, tracker, and run behavior plus a temporary SQLite store. Tests must not call real model CLIs or cmux/herdr; the disposable seed must not touch the shared store or lease database.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S1 | CLI command context | Run the seeded wrapup finalize and summary commands. Confirm the audit capture completes before the fake remove action, then inspect the generated Markdown after removal. Check that the escalated gate includes author and critic positions, open blocking findings, and strongest objection. | none | Disposable session with a removable feature worktree and seeded F2 escalated plan audit |
| S2 | CLI command context | Run wrapup summary for the seeded no-record session. Compare its bytes with the captured pre-change `buildSummary` baseline and confirm there is no plan-gate heading or inserted blank line. | none | Disposable no-record session and baseline summary bytes |
| S3 | CLI command context | Run wrapup summary for two audited feature refs and duplicate worktrees for one ref. Confirm each distinct feature appears once under its exact ref and contains only its own audit. | none | Two audited features, duplicate prepared worktrees for one feature, and seeded F2 events |
| S6 | CLI command context | Run summary generation with metacharacters and embedded newlines in untrusted audit fields. Confirm they appear as literal escaped text and cannot create headings or list items. | none | Seeded audit strings containing Markdown control characters and line breaks |

### Seed data and fixtures

During build, add an idempotent `signoff-seed.sh` and companion TypeScript helper under this F7 folder, following the F6 seed's guarded, marker-owned temporary-root pattern. Create a disposable repository with canonical feature branches/worktrees, a temporary SQLite store with real F2 events, prepared session rows, and fake tracker resolution. Include an approved HLD round, escalated plan gate, two distinct features, duplicate worktrees for one feature, a no-record feature, an unresolved ref, issue-numbered branch fallback, and Markdown metacharacters. Preserve a byte baseline from the current `buildSummary` for the no-audit case. Reset may remove only the marked temporary root and its contents.

### Accounts

No accounts or external login. Login is `none` for every scenario.

### Flags and config

No new feature flag or configuration is required. Use isolated test environment paths for the temporary SQLite store and disposable home; do not use model runtime configuration.

### Services

No external service, browser, or port is needed. The generated summary is read through the CLI command context; no `maestro ports` lookup is required.

### Stubs and reset

Use fake git, mux, tracker, and run dependencies; use the temporary SQLite store only for the persistence/migration scenarios. Do not call a real model CLI or cmux/herdr session. Reset with the seed script's `--reset`, which must validate its marker and remove only its disposable temp root.

### Setup command

`bash .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/signoff-seed.sh`

# QA Plan: In-flight UX keeps the path it started
**Status:** Approved
**Feature:** F13 In-flight UX keeps the path it started (#274)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Event-first classification: `gate_start` and lone `ux_approval` each select rendered even with a stray mockup; with no event, `ux.md` selects prose; recursively nested lowercase `.html`, `.htm`, `.txt`, or `.ansi` under `mockups/` selects prose; unsupported-only files such as `logo.png` and an empty feature select new. A missing mockups directory is empty, while unreadable or symlinked evidence errors. | F13 AC1 | automated | n | `test/feature/ux-gate-store.test.ts` — classifier precedence, artifact extensions, nested renderables, empty/new and unsafe tree cases |
| S2 | UX start on prose returns path `prose`, `created:false`, and no `startedAt`, writes no event, and reports the same result shape through CLI text and MCP. Starting on new writes `gate_start` and reports rendered; repeating preserves the first timestamp. A lone prior `ux_approval` reports rendered and receives the idempotent start marker. | F13 AC1 | automated | n | `test/feature/ux-gate-store.test.ts` — start/classification and idempotency; `test/feature/feature-approval.test.ts` — CLI and MCP UX-start output |
| S3 | Prose approval checks and commits `ux.md` without hashing renderables, creating `gate_start`, or appending `ux_approval`; reopening and reapproving also creates only a plain approval commit. Reapproving an unchanged valid prose approval remains idempotent. | F13 AC1 | automated | n | `test/feature/approve.test.ts` — prose approval, reopen/reapprove, and idempotency |
| S4 | New and rendered UX approval retains F10 behavior: exact renderable digest and file set are recorded in `ux_approval`, with idempotent start and approval evidence. | F13 AC2 | automated | n | `test/feature/approve.test.ts` — rendered/new UX approval evidence and digest |
| S5 | `deriveStage` accepts an unchanged Approved prose `ux.md` without a hash record, but returns Draft or changed prose to UX. For rendered paths it still blocks incomplete approval and changed renderable bytes; for new paths it remains at UX. A successful empty event read is distinct from a reader error. | F13 AC1 | automated | n | `test/feature/stage.test.ts` — prose continuity, draft/change, rendered incomplete/drift, and new path readiness |
| S6 | A throwing event reader blocks stage derivation at UX with `ready:false` and reason `UX gate store unavailable`; UX start and approval return structured `store_unavailable` before any event, document, or commit mutation. | F13 AC1 | automated | n | `test/feature/stage.test.ts` — throwing reader; `test/feature/ux-gate-store.test.ts` — unavailable store; `test/feature/approve.test.ts` — approval failure without mutation |
| S7 | Existing approval commits for UX and other stage documents remain untouched when the feature behavior ships; compare recorded commit SHAs before and after exercising stage derivation and approval paths. | F13 AC3 | automated | n | `test/feature/approve.test.ts` — existing approval commit preservation; `test/feature/feature-approval.test.ts` — approval commit identity |
| S8 | `f2-ux.md` calls UX start once and branches on the returned `path`: prose retains the existing document/check/pane flow without requiring a rendered page; rendered follows F10's rendered-page flow; failed start halts the flow. The skill does not infer artifact type itself. | F13 AC1 | automated | n | `test/skills/f2-ux.test.ts` — path-based branch and store-error behavior, if present; otherwise add coverage to the existing UX prompt test under `test/feature/` |
| S9 | The shared classifier decision is pure and reused by UX start, approval, and stage derivation: event rows outrank artifacts, `ux.md` or renderables select prose only without rendered events, and it performs no writes. Paths use normalized gate identity and the feature folder resolved from `FeatureRef`. | F13 AC1 | automated | n | `test/feature/ux-gate-store.test.ts` — pure decision table and adapter identity/no-write behavior |

### Seed data and fixtures

Automated tests should use temporary feature folders and the existing fake store, with isolated temporary Git repositories where approval commit history is under test. Include fixtures for `gate_start`, lone `ux_approval`, `ux.md` in Draft and Approved states, nested supported renderables, unsupported-only mockups, empty/missing mockups, a throwing event reader, and existing approval commits. No persistent seed data is needed.

### Accounts

No accounts or external login. Login is none.

### Flags and config

No feature flag or configuration is required. Use isolated fake stores and temporary feature roots in tests.

### Services

No external or long-running service is needed; automated coverage uses temporary directories, fake stores, and temporary Git repositories. `maestro ports` was attempted, but the sandbox could not write `.env.worktree`, so no port assignment is available or needed.

### Stubs and reset

Use the existing fake gate-event store and throwing-reader stubs. Keep all generated documents, mockups, event rows, and Git commits inside test temporary directories; test cleanup removes them. Do not invoke a model CLI or cmux session.

### Setup command

`npm install`

## Risk areas

- **Path precedence:** a rendered event must outrank later stray files, while an `ux_approval` without `gate_start` still establishes rendered history. Unsupported files alone must not trigger prose classification.
- **Accidental prose-to-rendered transition:** prose UX start must not write rendered evidence; otherwise subsequent approval or stage checks could switch contracts.
- **Historical approval compatibility:** Approved prose without a digest must remain valid when unchanged, and no existing approval commit may be rewritten or reconstructed.
- **Fail-closed store behavior:** an outage must not be mistaken for an empty event list or silently classified as prose; start, approval, and readiness must fail without mutation or advancement.
- **F10 regression:** new/rendered UX must preserve digest, incomplete-approval, drift, and idempotent timestamp behavior.
- **Adapter contract:** CLI output and MCP result must expose `path`; prose results must omit `startedAt`, while rendered starts retain it.
- **Skill divergence:** `f2-ux.md` must branch on UX-start's reported path instead of maintaining another artifact classifier.
- **Test coverage availability:** confirm the skill-prose test location when implementing; if `test/skills/f2-ux.test.ts` does not exist, extend the current feature UX prompt test rather than leaving the path branch untested.

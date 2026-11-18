# QA Plan: Agent-approved gates section on the PR
**Status:** Approved
**Feature:** F8 Agent-approved gates section on the PR (#269)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | On a feature branch with F2 verdict records, `pr_create` writes exactly one managed “Agent-approved gates” section containing the F6 audit projection between the exact start and end marker lines. | F8 AC1 | automated | y | `test/pr/create.test.ts` — create with seeded feature audit via `fakeGh`; `test/pr/agent-gates.test.ts` — section rendering and marker framing |
| S2 | First insertion follows caller prose and precedes a caller-supplied final `Closes #N`; when `create.ts` must append the missing `Closes #N`, the generated section still precedes that appended line. | F8 | automated | y | `test/pr/agent-gates.test.ts` — insertion before final closing reference; `test/pr/create.test.ts` — generated section before appended closing reference |
| S3 | On rerun, a single existing block is refreshed in place: bytes before and after its markers remain unchanged, including authored prose and an existing `Closes` line; applying the same audit twice is byte-identical. | F8 AC2 | automated | y | `test/pr/agent-gates.test.ts` — exact surrounding-body preservation and idempotence; `test/pr/create.test.ts` — PATCH receives refreshed body |
| S4 | When a feature has no audit records, a non-feature branch resolves, or no feature resolves, no section remains; any prior valid managed block is removed while other body text and `Closes` remain. Exercise each absence cause separately. | F8 AC3 | automated | y | `test/pr/create.test.ts` — no records, non-feature ref, and no feature removal via `fakeGh`; `test/pr/agent-gates.test.ts` — complete block removal |
| S5 | If branch-first `refFor` reports `not_found` and linked issue state exists, the issue's PRD marker resolves the feature and its audit; a canonical branch resolves directly without querying the tracker. | F8 | automated | y | `test/pr/create.test.ts` — linked-issue fallback resolves matching feature and canonical branch precedence |
| S6 | A linked issue with no PRD marker, a missing PRD, or otherwise `not_found` on fallback confirms absence and removes an old section; an issue number alone never attributes an audit. | F8 | automated | y | `test/pr/create.test.ts` — fallback `not_found` variants remove stale section |
| S7 | Tracker, feature-resolution, or store-read errors, and corrupt/unsupported audit events, are treated as unknown: preserve the supplied body including its current section, continue normal PR creation, and emit a diagnostic without stored text. | F8 | automated | n | `test/pr/create.test.ts` — fake tracker failure, store failure, and corrupt event diagnostic/body preservation |
| S8 | Unmatched, reversed, nested, or duplicate exact-line markers produce a clear body error before GitHub create/PATCH; fake GitHub records no body write. Marker-like substrings in ordinary prose are not parsed as delimiters. | F8 | automated | n | `test/pr/agent-gates.test.ts` — malformed marker cases and exact-line parsing; `test/pr/create.test.ts` — no POST/PATCH on malformed body |
| S9 | Stored findings and reasons are safely escaped or normalized as Markdown text: embedded newlines cannot add headings or `Closes` lines, and marker-looking strings cannot open or close the managed section. | F8 | automated | y | `test/pr/agent-gates.test.ts` — Markdown escaping, newline normalization, and marker-looking stored strings |
| S10 | Rendered sections cover every `FeatureAudit` state: approved and blocked rounds, findings/blocking reasons, strongest objection or failure reason, same-runtime evidence, escalation positions/open findings, and final human verdict/reason when present; output invents no fields absent from F6. | F8 | automated | y | `test/pr/agent-gates.test.ts` — state rendering against seeded `FeatureAudit`; `test/pr/create.test.ts` — seeded store gate events project into PR body |

## Risk areas

- **Body ownership and boundaries:** preserve every caller byte outside an existing managed interior and only normalize separators required for first insertion or full-block removal. Keep `Closes` after the generated section, including when `create.ts` appends it.
- **Absence versus unavailable audit:** only confirmed no-feature/no-record outcomes remove a stale section. Tracker, resolution, store, or event failures must retain the supplied section and report a safe diagnostic.
- **Linked issue attribution:** fallback is allowed only after branch `not_found`, requires linked issue state and the tracker's PRD marker, and must select the matching local feature. Branch-resolved features take precedence.
- **Marker and stored-text safety:** exact-line marker validation must reject malformed/duplicate structures before GitHub body writes. Escaping must prevent stored text from creating Markdown structure or markers.
- **Projection fidelity:** display only fields present in F6 `FeatureAudit`; cover all verdict, escalation, same-runtime, failure, and human-verdict states without implying a complete F2 event log.
- **Update path:** `pr_create` supplies the next PATCH body; remote-only edits are not merged unless included by the caller. Sign-off fixtures must make this caller-body contract visible.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S1 | CLI command context (seeded fake GitHub PR body) | Run the setup command, then inspect the `first-create` rendered body. Confirm one marked section, the “Agent-approved gates” heading, the seeded audits, caller prose, and `Closes #269` in that order. | none | Disposable repository, temporary store with seeded F2 gate events, fake GitHub body capture |
| S2 | CLI command context (seeded fake GitHub PR body) | Inspect first-insert bodies with both a supplied closing reference and an omitted reference. Confirm the section precedes the final `Closes` line in both cases. | none | Caller prose with/without `Closes #269`; linked issue fixture |
| S3 | CLI command context (seeded fake GitHub PR body) | Inspect the rerun output after changing seeded audit data. Confirm only the managed section changed and surrounding caller prose plus `Closes` are retained; repeat with unchanged data and confirm byte-identical output. | none | Rerun caller body with an existing marked block and changed/unchanged seeded audits |
| S4 | CLI command context (seeded fake GitHub PR body) | Inspect no-record, non-feature, and no-feature rerun bodies. Confirm the old marked block is gone and remaining body text and closing reference are present. | none | Disposable feature with empty store, non-feature branch, and unresolved feature body fixtures |
| S5 | CLI command context (seeded fake GitHub PR body) | Inspect the issue-numbered branch output and confirm the audit matches the feature named by the linked issue PRD marker. Compare with a canonical branch run and confirm it resolves directly. | none | Linked issue `#269` with PRD marker, matching feature, and a seeded audit |
| S6 | CLI command context (seeded fake GitHub PR body) | Inspect fallback outputs for a linked issue without a PRD marker and for a missing PRD. Confirm both count as absence, remove an old section, and add no audit. | none | Fake tracker issue without marker and issue with marker pointing to absent PRD |
| S10 | CLI command context (seeded fake GitHub PR body) | Inspect the audit-state output. Confirm each seeded state is readable as text, findings and reasons remain contained within their list items, and no attempt IDs or revision hashes appear. | none | Seeded approved, blocked/escalated, same-runtime, failed, and human-verdict gate events |
| S9 | CLI command context (seeded fake GitHub PR body) | Inspect output seeded with newlines and marker-looking text in findings. Confirm it stays escaped inside the finding and cannot create another heading, closing line, or marker pair. | none | Gate finding and reason fixtures containing Markdown, newlines, and marker strings |

### Seed data and fixtures

During implementation, add an idempotent `signoff-seed.sh` in this feature folder. It should create an isolated disposable Git repository with a canonical feature branch and an issue-numbered branch, matching PRD/feature fixtures, a temporary SQLite store, and fake GitHub/tracker fixtures. Seed F2 round, escalation, and human-verdict events for HLD, QA plan, and plan gates. Capture first-create, changed-audit rerun, no-record removal, linked-issue fallback, non-feature removal, and audit-state PR bodies. Each seed run starts with fresh fake GitHub state and a fresh temporary store; do not contact GitHub or a real tracker.

### Accounts

No accounts or external login. Login is `none` for every scenario.

### Flags and config

No feature flag or new configuration is required. Use `fakeGh`, the existing fake tracker, and an injected temporary store; no model runtime configuration is used.

### Services

No web service or browser is required; the sign-off surface is the fake GitHub PR body rendered by the seed script. No ports are needed. `node src/cli/bin.ts ports` was attempted but could not write `.env.worktree` in this sandbox.

### Stubs and reset

Use `fakeGh`, the existing fake tracker, seeded gate events, and fake Git state only. Reset with the seed script's `--reset` option, which removes only the disposable repository and temporary store. Never call a real GitHub API, tracker, model CLI, or cmux session.

### Setup command

`bash .maestro/docs/features/agent-gates-mockup-ux/F8-agent-approved-gates-section-on-the-pr/signoff-seed.sh`

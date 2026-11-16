# QA Plan: Feature UX approval on the rendered page
**Status:** Approved
**Feature:** F10 Feature UX approval on the rendered page (#271)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | UI, CLI/MCP, and hybrid artifacts retain HTML, terminal success/error frames, and versions snapshots; cross-slice digest fixture shared with F11 proves canonical nested hybrid digest agreement. | F10 AC1 | automated | n | test/ux/renderables.test.ts — shared canonical digest fixture; test/feature/feature-approval.test.ts — artifact shapes |
| S2 | open_page with feature ref and kind ux returns /mockups/<prd>/<feature>/; a UX slug keeps its /ux/<slug>/ URL. | F10 AC2 | automated | n | test/serve/open.test.ts — feature URL and stable slug |
| S3 | f2-ux.md calls ux-start, prints the open_page URL, asks in the pane, routes changes to ux-designer/live annotator, and embeds no control in HTML. | F10 AC8 | automated | y | test/feature/ux-prompt.test.ts — prompt ordering, routing, static frames |
| S4 | Approval hashes exact bytes of every nested renderable including unlinked files and survives controller restart in isolated SQLite. Depends on F2 store.gateEvents, feat/263-verdict-record-and-round-engine-agent-ga, not yet merged. | F10 AC3 | automated | n | test/feature/approve.test.ts — nested approval and store replay |
| S5 | Repeating approval with the same op_key preserves the first event/timestamp; a later approval after artifact change creates a new event. Depends on F2 store.gateEvents. | F10 AC3 | automated | n | test/feature/approve.test.ts — ux_approval idempotency |
| S6 | A digest change during approve refuses success and records no matching approval evidence. Depends on F2 store.gateEvents. | F10 AC3 | automated | n | test/feature/approve.test.ts — digest-change-during-approve refusal |
| S7 | Symlinked mockups roots/directories/files fail closed for hashing and approval and are not followed during listing. | F10 AC3 | automated | n | test/ux/renderables.test.ts — symlink refusal; test/serve/server.test.ts — safe traversal |
| S8 | Both /mockups/<prd>/<feature>/ and /ux/<slug>/ list the same recursive HTML, .htm, .txt, and .ansi set, excluding assets and metadata. | F10 AC4 | automated | n | test/serve/server.test.ts — nested hybrid listing on both routes |
| S9 | Direct .htm requests are served as HTML with normal HTML response protections. | F10 AC4 | automated | n | test/serve/server.test.ts — .htm HTML route |
| S10 | Adding, changing, or removing a renderable reopens UX with sorted paths; ux.md-only edits retain changed-since-approval behavior. Depends on F2 store.gateEvents. | F10 AC5 | automated | n | test/feature/stage.test.ts — renderable drift and document drift |
| S11 | Approved legacy prose with neither ux_approval nor gate_start remains ungated by hashes; gate_start without ux_approval is incomplete and returns to UX. Depends on F2 store.gateEvents. | F10 AC5 | automated | n | test/feature/stage.test.ts — legacy prose and incomplete approval (F13 compatibility) |
| S12 | ux.md remains a short required-section index; missing, escaping, symlinked, and non-renderable references fail with named paths. | F10 AC7 | automated | n | test/feature/check.test.ts and test/ux/check.test.ts — index validation |
| S13 | Reviewer can inspect task mockup and UX-review slug indexes, confirm route parity for top-level and nested HTML/.htm/.txt/.ansi, open artifacts including the SGR error frame, and see no approval control. | F10 AC4 | manual | y | Browser review of seeded task and UX-slug indexes |
| S14 | Controller prints feature URL then asks in pane; change request returns to designer/annotator while approval remains a pane action. | F10 AC8 | manual | y | Walk f2-ux.md flow with seeded feature |
| S15 | UX start stores durable event; repeat returns first timestamp; unavailable store blocks the approval ask. Depends on F2 store.gateEvents. | F10 AC9 | automated | n | test/feature/ux-start.test.ts — repeat, restart, and store failure |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S3 | http://127.0.0.1:${MAESTRO_PORT}/mockups/agent-gates-mockup-ux/F10-feature-ux-approval-on-the-rendered-page/ | Verify the UX prompt prints this URL before the pane ask, and that approval/change choices are in the pane only. | none | F10 committed mockups |
| S13 | http://127.0.0.1:${MAESTRO_PORT}/mockups/tasks/T9910-f10-ux-approval-demo/ | Confirm top-level and nested renderables appear, CSS and logo are excluded, open .html/.htm and terminal frames, and confirm the ANSI error is rendered. | none | T9910-f10-ux-approval-demo disposable task fixture |
| S13 | http://127.0.0.1:${MAESTRO_PORT}/ux/f10-ux-approval-demo/ | Confirm the UX-slug page lists the same renderables as the task route, excludes CSS/logo, serves the nested .htm and ANSI error frame, and preserves its v1 snapshot link. | none | f10-ux-approval-demo disposable UX-review fixture |
| S14 | http://127.0.0.1:${MAESTRO_PORT}/mockups/agent-gates-mockup-ux/F10-feature-ux-approval-on-the-rendered-page/ | Open the URL printed by open_page; verify pane asks after printing it. Request changes and confirm routing to designer/annotator; verify page has no approval control. | none | F10 committed mockups |

### Seed data and fixtures

signoff-seed.sh creates both .maestro/docs/features/tasks/T9910-f10-ux-approval-demo/ and .maestro/docs/ux/f10-ux-approval-demo/. Each has top-level and nested .html/.htm/.txt/.ansi renderables (the ANSI error frame contains real SGR color), excluded style.css and logo.png assets, and a versions/v1 snapshot. The UX slug has an ux.md index with required sections. The script is idempotent and reset removes only these two disposable folders. No store is seeded for manual scenarios; automated store cases use isolated temp SQLite. The canonical digest fixture is shared with F11. Automated tests use temp Git repos, server harness, and fake opener; never a real model CLI or cmux.

### Accounts

No accounts or external login. Login is none.

### Flags and config

No new feature flag or config. Use current worktree docs root and isolated store for sign-off fixture.

### Services

maestro ports confirmed MAESTRO_PORT=27260 in .env.worktree. Readiness URLs use ${MAESTRO_PORT}. No external services.

### Stubs and reset

Automated tests use temporary roots and port 0, isolated SQLite, and fake opener. No model CLI or cmux/herdr. The two generated fixture folders are disposable and should not be committed; run bash .maestro/docs/features/agent-gates-mockup-ux/F10-feature-ux-approval-on-the-rendered-page/signoff-seed.sh --reset before commits.

### Setup command

bash .maestro/docs/features/agent-gates-mockup-ux/F10-feature-ux-approval-on-the-rendered-page/signoff-seed.sh && maestro serve

## Risk areas

- F2 integration: store-backed approval, UX start, stage, restart, idempotency, legacy, and incomplete-approval scenarios depend on feat/263 store.gateEvents.
- Digest agreement: F10 and F11 must share path sorting, lowercase extensions, byte hashing, and canonical length-prefixed aggregate encoding.
- Approval race/durability: edits during approval, commit errors, and store failures must never create false approval; commit without evidence is incomplete.
- Legacy classification: prose approvals with neither event remain compatible, while gate_start without approval returns to UX.
- Path safety: symlinks, traversal, absolute paths, and unsupported extensions must fail closed.
- Route parity: both indexes must list identical recursive sets; .htm must serve as HTML while UX versions/reference behavior remains.
- Human decision boundary: URL is printed, ask is in pane, frames remain static, and no HTML control approves UX.

# QA Plan: ux-review on the rendered page
**Status:** Approved
**Feature:** F11 ux-review on the rendered page (#272)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | A hybrid review supplies HTML UI screens and `.txt`/`.ansi` success and error frames on one rendered page; `ux.md` remains an index and versions/annotator iteration remain available. | F11 AC1 | manual | y | Inspect the seeded `/ux/f11-rendered-review/` page and its HTML, text, ANSI, and nested states in light and dark appearance. |
| S2 | Approval opens `open_page({ ref: slug, kind: 'ux' })`, prints the returned serve-origin `/ux/<slug>/` URL, asks for explicit pane approval, settles only after yes, checks after settle, and returns to iteration through ux-designer on “More changes first” or later drift. | F11 AC2 | manual | y | Follow the seeded pane approval and drift flow; verify no approval control is embedded in the mockup. |
| S3 | Settlement writes deterministic `settled.json` with exact-byte hashes for every renderable file, including unindexed nested files, and commits it together with `ux.md` and `mockups/`; re-settlement replaces the record. | F11 AC3 | automated | n | `test/ux/settle.test.ts` — manifest bytes, nested/unindexed files, approval commit paths, and replacement on re-settle |
| S4 | Adding, byte-changing, or removing any top-level or nested renderable produces `changed` with one sorted, operation-specific finding per path; a missing hashed file is changed, and an `ux.md`-only edit retains the existing changed-since-approval behavior. | F11 AC5 | automated | n | `test/ux/settled.test.ts` — added/changed/removed nested paths, missing hashed path, stable ordering, and index-only edit |
| S5 | An older Approved review without a record reports `unhashed`; malformed, duplicate, unsorted, inconsistent, unreadable, or symlinked records report `invalid` without following the link. | F11 AC5 | automated | n | `test/ux/settled.test.ts` — legacy approval, malformed manifest variants, digest mismatch, and symlink refusal |
| S6 | Draft reviews ignore stale settlement records and remain `draft`; an absent/unrecognized status cannot pass as a clean draft. | F11 AC5 | automated | n | `test/ux/settled.test.ts` — stale record ignored for Draft and invalid status finding |
| S7 | Missing `mockups/`, an empty renderable set, and symlinked/unreadable renderable trees fail closed: check returns path-specific `invalid`, while settle refuses before changing status or creating a record. | F11 AC3 | automated | n | `test/ux/settled.test.ts` and `test/ux/settle.test.ts` — missing/empty/unsafe tree check and no-mutation refusal |
| S8 | Refused settlement leaves no new manifest and preserves prior status/manifest; commit failure restores both prior `ux.md` status and manifest bytes while surfacing the git error. | F11 AC3 | automated | n | `test/ux/settle.test.ts` — structural refusal and injected commit failure rollback |
| S9 | `ux check` human output prints findings then `settled: <state>`, JSON is exactly `{ findings, settled }`, and exit status is 0 only for clean Draft/settled and 1 for findings, changed, unhashed, or invalid. | F11 AC5 | automated | n | `test/cli/ux.test.ts` — human output, JSON shape, and clean/error exit codes |
| S10 | MCP `ux_check` returns the same structured `{ findings, settled }` result for clean, drift, legacy, invalid, and structural-failure states without converting validation findings into a tool invocation error. | F11 AC5 | automated | n | `test/mcp/ux-tools.test.ts` — structured ux_check states and findings |
| S11 | `open_page` with `{ ref: slug, kind: 'ux' }` returns `<serve-origin>/ux/<slug>/`. | F11 AC2 | automated | n | `test/serve/open-page.test.ts` — UX kind returns configured serve origin and slug route |
| S12 | `/ux/<slug>/` lists exactly the recursive renderable set and excludes assets; index validation identifies missing, escaping, and unsupported references by path. These F10-owned behaviors are integration scenarios to verify on F11's branch after merging F10. | F11 AC4 | automated | n | `test/serve/ux-routes.test.ts` and `test/ux/check.test.ts` — F10 integration: exact recursive listing and named bad index paths after F10 merge |
| S13 | The ux-review skill asks for pane approval on the rendered page, settles only after approval, checks immediately after settle, routes drift to iteration/re-approval, and never edits `ux.md` or `mockups/` itself. | F11 AC9 | automated | n | `test/skills/ux-review.test.ts` — pane ask, settle/check order, drift iteration, and no-direct-edit instructions |
| S14 | CLI/MCP review frames include `.txt` and `.ansi` success and error states, and hybrid review guidance keeps both UI and CLI/MCP surfaces together. | F11 AC1 | automated | n | `test/skills/ux-review.test.ts` — frame requirements and hybrid review instructions; fixture assertions for `mockups/*.txt` and `mockups/*.ansi` |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S1 | `http://127.0.0.1:${MAESTRO_SERVE_PORT}/ux/f11-rendered-review/` | Inspect the page's exact file list; open each HTML and terminal frame. Confirm nested HTML, visible `.txt` output and `.ansi` error state, CSS omission, readable light/dark presentation, and that the page itself contains no approval control. | none | Seeded `.maestro/docs/ux/f11-rendered-review/` fixture |
| S2 | `http://127.0.0.1:${MAESTRO_SERVE_PORT}/ux/f11-rendered-review/` | In the controller pane, confirm the URL is printed and the person is asked “Approve this design?” outside the page. Choose yes and verify settle precedes check; in a reset copy choose “More changes first,” then change a renderable after settlement and verify the flow returns to ux-designer, checks, and requests approval again. | none | Seeded `.maestro/docs/ux/f11-rendered-review/` fixture and pane transcript |

### Seed data and fixtures

Run the setup command to create `.maestro/docs/ux/f11-rendered-review/` with a short required-section `ux.md`, `mockups/checkout.html`, `mockups/output.txt`, `mockups/errors/failure.ansi`, `mockups/nested/confirmation.htm`, and nonrenderable `mockups/style.css`. The renderable list should contain exactly the four HTML/TXT/ANSI files. Reset with `bash .maestro/docs/features/agent-gates-mockup-ux/F11-ux-review-on-the-rendered-page/signoff-seed.sh --reset`. Automated tests must use temporary roots; tests never launch a real model CLI.

### Accounts

No accounts or external login. Login is `none` for all scenarios.

### Flags and config

No feature flag, database, or external service is required. Use the current worktree docs root and the configured serve origin. The route URL uses `${MAESTRO_SERVE_PORT}`, populated from the worktree's `node src/cli/bin.ts serve --json` output or `maestro ports` when writable.

### Services

Use the current worktree Maestro docs server. Obtain the assigned port from `node src/cli/bin.ts serve --json` or `maestro ports`; the sign-off URL uses `http://127.0.0.1:${MAESTRO_SERVE_PORT}`. No external services are required.

### Stubs and reset

No model CLI, cmux/herdr session, or external service is required. Pane-flow review is manual against the feature-start controller flow or its transcript. Reset the generated review fixture with the seed script's `--reset` option. Automated settle/check tests use isolated temporary git repositories and injected git failures.

### Setup command

`bash .maestro/docs/features/agent-gates-mockup-ux/F11-ux-review-on-the-rendered-page/signoff-seed.sh`

## Risk areas

- **Approval durability:** The record must be committed with the approved index and renderable folder; a working-tree-only record is not a durable approval.
- **Exact renderable boundary:** Hash and listing sets must include every nested `.html`, `.htm`, `.txt`, and `.ansi` file, not only index references, and exclude assets such as CSS and images.
- **Byte fidelity:** Hash exact bytes, not decoded or normalized text; newline changes and binary-safe edge cases must register as drift.
- **Fail-closed paths:** Missing/empty roots, symlinked records or descendants, malformed manifests, and unsafe paths must never report settled or follow a link outside the review root.
- **Rollback:** Refusal must happen before mutation; failed commit must restore both prior status and record bytes while preserving the original git error.
- **State/output parity:** Human CLI, JSON CLI, and MCP must agree on findings and settlement state; only clean Draft/settled passes.
- **Pane workflow:** Approval occurs after inspecting the served page and before settle; drift or a change request returns to designer iteration, and the controller does not edit UX artifacts.
- **F10 dependency:** Listing and index-reference integration scenarios depend on F10's shared renderables contract and must be rerun on the F11 branch after merging F10; do not duplicate F10's walker/parser implementation.

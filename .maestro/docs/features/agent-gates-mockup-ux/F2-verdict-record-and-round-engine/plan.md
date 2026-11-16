# Plan: Verdict record and round engine

**Status:** Draft
**Feature:** F2 Verdict record and round engine (#263)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F2-verdict-record-and-round-engine/architecture.md@cbe8d26
**UX:** .maestro/docs/features/agent-gates-mockup-ux/F2-verdict-record-and-round-engine/ux.md@ddc8d53
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F2-verdict-record-and-round-engine/qa-plan.md@2e7de9e

## Global constraints

- Work test first. Task 1 alone writes failing automated tests for every QA scenario S1–S17 before any implementation. Later tasks make those tests pass without weakening them. Preserve the approved PRD, architecture, UX, mockups, and QA plan. F3 owns `agents/reviewer.md`; F4 owns feature-start prompts; F12 owns pre-opt-in classification. F2 supplies their documented interfaces, not their behavior.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), and `.ts` suffixes on relative imports. Add no dependencies or native modules. Runtime dependencies remain `yaml`, `zod`, and `@modelcontextprotocol/server`; dev dependencies remain `typescript` and `@types/node`. Only `src/config/` and `src/runner/` read `process.env`, apart from the documented OpenCode plugin exception; pass environment, clock, and probe into other modules.
- Store migrations are append-only `{ id, sql }` entries. Append `2026-11-16-feature-gate-events` after the current final migration; never edit or reorder earlier entries or reuse an id. Keep `Store` and SQLite changes additive. Sibling `feat-240` also edits `src/store/sqlite.ts`, `src/store/store.ts`, and `src/mcp/tools.ts`; the controller must review integration conflicts against the then-current branch, preserving both APIs.
- Gate records in the shared checkout SQLite database are authoritative; the Markdown audit is a projection. Use a temp repository, isolated SQLite store, and temp `MAESTRO_HOME` for tests. Never touch `~/.maestro/leases.db`. Tests use fake author/reviewer runs and reports, never a real model CLI or cmux/herdr session. No seed database, test account, credential, external service, browser, or port is needed. The QA plan's setup command is a targeted test command, not a seed step. Reset by deleting each disposable repository and store.
- Targeted tests run with `npm run test:file -- <files>`, never bare `node --test`. After implementation, run `npm run typecheck` and one full `npm run test:quiet`; the controller dispatches `qa` on the cheapest cloud tier for the pre-PR full-suite gate. Before a heavy command, obtain and release a Maestro CPU lease. Never pass bypass-approval or danger-full-access options.
- `Tier: pool` means omit the tier override. All tasks use pool; the engine's risk is managed by explicit tests and review, with escalation only if that run proves weak. Tasks in the same wave own disjoint files. Review each diff with `git diff` and the `reviewer` role before commit. Commits use the two trailers required by AGENTS.md.
- `tech-writer` may edit `docs/setup.md`: `.maestro/config.yml` sets `docs_paths: ["docs/**"]`, and `.maestro/roles/tech-writer.md` allows `docs/**`. That role owns only the setup documentation task. The QA fixture setup stays in the dev test task.

## Waves

Wave 1 contains Task 1 only. It establishes red tests for S1–S17 and the shared fake verdict fixture. Wave 2 contains Tasks 2–5: store, document helpers, verdict parser, and setup documentation. Their file lists do not overlap. Wave 3 contains Task 6, the step engine; it depends on the store, document, and parser contracts. Wave 4 contains Task 7, the approval and shared surface integration. Wave 5 contains Tasks 8 and 9, the CLI and MCP adapters, with disjoint files. Dependencies, not wave numbers alone, control readiness. Run the QA setup command after wave 5, then typecheck and the full suite.

### Task 1. Write failing tests and fake reviewer fixtures

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/feature/gate.test.ts, test/feature/approve.test.ts, test/feature/surface.test.ts, test/store/migrations.test.ts, test/store/sqlite.test.ts, test/helpers/gate.ts, test/fixtures/gate-verdict.json
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17

Add or extend the five test files named by the QA plan. Put disposable repo/store and fake run helpers under `test/`; add one versioned JSON verdict fixture shared with F3, containing complete approval, each of four supported blocking reasons, nit, and malformed/incomplete forms. Keep each S-id visible in test names. Tests must assert behavior through public entry points and persisted state, not merely mirror helper implementation. Production changes are forbidden, except type-only imports needed to compile (prefer none). Do not change `src/`, `docs/setup.md`, or existing approved docs.

Cover S1 and S12–S13 in approve tests; S2–S11 and S13, S15–S16 in gate tests; S14 in migration/SQLite tests; and S17 in surface tests. In particular, test the two-controller reservation race, recovery by `gate_attempt` tag after reservation, one retry per failed attempt pair, reopening the store, stale prose after verdict, unchanged hash for Status/audit edits, and the approval commit containing both audit and Status. Test CLI/MCP envelope and stable error fields through fake adapters. Run the QA plan command `npm run test:file -- test/feature/gate.test.ts test/feature/approve.test.ts test/feature/surface.test.ts test/store/migrations.test.ts test/store/sqlite.test.ts`; record which assertions are red and which existing assertions remain green. A missing new module may make a new test file fail to load; arrange tests to expose scenario failures where possible without adding production code. Do not run the full suite as Task 1's gate.

### Task 2. Add durable gate-event storage

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts
**Covers:** S6, S9, S11, S14, S15

Append the migration for immutable gate identity, append-only versioned events, uniqueness keys for logical operations, and gate/sequence replay index. Add typed `gateEvents.forGate` and `gateEvents.appendOnce` APIs, transaction-guarded claims with bounded expiry, and a read-only projection usable by later audit consumers. Validate event versions on read and reject unknown ones. Key by `FeatureRef.key`, exact stage, and normalized repository-relative path; reject escaping or mismatched paths. Keep existing store APIs and earlier migrations intact. Ensure reservation, append, replay, and claim operations survive reopen and concurrent calls. Run targeted store tests, then typecheck after dependent types exist.

### Task 3. Implement revision hash and audit rendering

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/gate-doc.ts
**Covers:** S3, S7, S13, S16

Hash UTF-8 text after CRLF normalization, excluding exactly one complete marked gate-audit block and exactly one `**Status:**` header line. Reject duplicate, reversed, or unmatched markers and zero or multiple Status lines. Preserve all other whitespace. Render deterministic, Markdown-safe audit text from typed event input, in event order, using the UX's round, attempt, finding, runtime, revision, escalation, and human-verdict labels. Replace only the marked block, insert once if missing, and avoid rewrites for identical output; keep required `feature check` sections untouched. Export pure hash/render helpers for the engine and approval path. Run targeted gate tests for hash and audit behavior.

### Task 4. Parse the versioned reviewer verdict

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/gate-verdict.ts
**Covers:** S4, S5, S8

Parse the explicit versioned payload in final `Report.result` according to the Task 1 shared fixture. Require findings, a nonempty strongest objection, and an explicit recommendation. Preserve original finding text, blocking flag, and reason. Effective blockers use only `correctness`, `missing_requirement`, `untestable_plan`, and `prd_hld_contradiction`; a nit stays nonblocking. Reject absent or invalid reason on a blocking finding, omitted fields, and contradictory approval. Return a typed complete verdict or an incomplete/malformed result for the engine's retry; never infer approval from free prose. Keep the schema fixture compatible with F3's future reviewer instructions. Run targeted gate tests for the verdict matrix.

### Task 5. Document gate commands and evidence

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** S1, S10, S11, S12, S17

Add a concise section near the existing feature command and `workflow.auto_approve` guidance. Explain `feature gate DOC --author-run RUN_ID`, the `wait` → gate call, `revise` → resubmit, `approved` → `feature approve`, and `escalate` → explicit person decision flows. Document `feature gate-verdict DOC --verdict approve|changes-requested --reason TEXT`, the one-retry/three-round cap, stale-hash refusal, same-runtime mark, and that unlisted stages retain ordinary approval. Name the MCP equivalents and the durable store versus readable audit. Keep the existing opt-in paragraph accurate. No tests or source edits. Check wording against the approved architecture and UX; runtime behavior must be verified after implementation.

### Task 6. Build the restart-safe gate step engine

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Tasks 2, 3, 4
**Files:** src/feature/gate.ts
**Covers:** S2–S11, S13, S15, S16

Implement one bounded step per call for `hld`, `qa-plan`, or `plan` listed in loaded config. Validate doc, author run, checkout, hash, and eligibility before reserving. Persist a stable attempt key, dispatch `reviewer` with `reviews: <author-run>` and `gate_attempt`, same cwd and no per-run worktree, then return `wait`. Reconcile a reserved attempt against tagged persisted runs before another launch. Use a claim and transaction for competing controllers; do not hold a SQLite transaction across dispatch. Read only concluded reports and runtime evidence, retry once on launch/report/parse/runtime failure, and count one stored round for a complete verdict or two failures. Store old-hash round history when prose changes during review; return `resubmit` with both hashes. Record author revisions once, stop at approval, and escalate after at most three rounds with both positions, open blockers, and strongest objection. A change request persists the human path and suppresses critic launch across revisions. Rebuild the audit from events after a successful append; a failed audit write remains repairable on the next call. Do not implement F4 prompts or F12 classification. Run targeted gate tests and read failures.

### Task 7. Enforce approval evidence and share feature surfaces

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Tasks 2, 3, 6
**Files:** src/feature/approve.ts, src/feature/surface.ts
**Covers:** S1, S11–S13, S17

In `featureApprove`, load the listed-stage decision and shared store. Keep the current check/stamp/commit path for unlisted stages. For listed stages, check the current revision and typed store evidence after `feature check`, before every mutation branch including already-Approved and empty-marker-commit cases. Accept a complete matching critic approval, or a matching human approval only after escalation, durable human path, or F12-provided pre-opt-in classification; do not infer that classification from caller text. A later change request outranks an older critic approval. Refuse stale, absent, invalid, or ineligible evidence without changing the doc. Refresh audit, recheck hash and evidence, stamp Status, and commit the exact audit plus Status in one approval commit so `changedSinceApproval` stays false. Add shared `featureGate` and `featureGateVerdict` surfaces with the approved action envelope and stable error code/path/hash fields. Human verdict requires an explicit decision and reason where required. Run targeted approve and surface tests.

### Task 8. Expose gate commands in the CLI

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 7
**Files:** src/cli/main.ts, src/cli/args.ts
**Covers:** S2, S10–S12, S17

Parse `feature gate DOC --author-run RUN_ID` and `feature gate-verdict DOC --verdict approve|changes-requested --reason TEXT`; route both to the shared surfaces. Render `ACTION` and `NEXT` before long evidence, preserve copyable `FEATURE`, `STAGE`, full `REVISION: sha256:<hash>`, and `ROUNDS: N of 3`; show action-specific labels and same-runtime wording from the UX. Render stable `ERROR [code]` with path/hash information. Do not derive a second state machine in CLI. Run targeted surface tests and CLI-specific tests if existing harnesses require them.

### Task 9. Expose gate tools in MCP

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 7
**Files:** src/mcp/tools.ts
**Covers:** S2, S10–S12, S17

Register `feature_gate {path, author_run_id?}` and `feature_gate_verdict {path, verdict, reason}` using shared surfaces. Preserve the exact success envelope and `{error: {code, message, path?, current_revision_hash?, verdict_revision_hash?}}` refusal form. Keep existing tools and registrations intact; reconcile carefully with sibling `feat-240` edits in this file. Run targeted surface/MCP tests. After Tasks 8 and 9, run the QA plan's targeted command, `npm run typecheck`, and the leased full suite `npm run test:quiet`; resolve concrete failures, review diffs, then hand off for QA and PR gates.

# Plan: Audit on feature stage and status

**Status:** Approved
**Feature:** F6 Audit on feature stage and status (#267)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status/architecture.md@3da8cbb
**UX:** .maestro/docs/features/agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status/ux.md@465b376
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status/qa-plan.md@d1d4133

## Global constraints

- Work test first. Task 1 alone in wave 1 writes failing automated tests for every QA scenario S1–S8 before production changes. Later tasks make those tests pass without weakening their assertions. Preserve the approved PRD, architecture, UX, mockups, and QA plan. This feature reads F2 events; it does not change approval authority or gate persistence.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), and `.ts` suffixes on relative imports. Add no dependencies or native modules. Runtime dependencies remain `yaml`, `zod`, and `@modelcontextprotocol/server`; dev dependencies remain `typescript` and `@types/node`. Only `src/config/` and `src/runner/` read `process.env`, apart from the documented OpenCode plugin exception; pass `env`, clock, and probe through existing interfaces. No migration is needed.
- Use F2's shared checkout store and exact `(feature_key, stage, doc_path)` identity. `featureAudit` is a read-only projection; it must never authorize approval. Keep historical event order, failed-round omissions, optional fields, and human-verdict precedence exactly as the approved architecture and UX specify. A no-record response must serialize byte-for-byte as before.
- Status attribution uses only each included run's `cwd` resolved by `refFor(cwd, ctx.env)`. Cache per cwd and feature key for one call. Canonical feature branches resolve; do not extend `refFor` to issue-numbered branches in this feature. Preserve existing status calculations, filtered/unfiltered result shapes, and unknown-run errors when changing `status` to async.
- Tests use disposable canonical-branch repositories/worktrees, temporary checkout-local SQLite stores, a temporary `MAESTRO_HOME`, fake runs/attempts, and F2 fixture events. Never call a real model CLI, mux session, or GitHub in tests. The current application has no store-path environment override: stage opens the configured checkout store and status uses `Ctx.store`. The controller chose a temporary checkout whose `.maestro/maestro.db` is the isolated store; the seed must refuse any store outside that checkout. Do not add an env override or write to a user's shared store or lease database.
- Run targeted tests with `npm run test:file -- <files>`, never bare `node --test`. After implementation run `npm run typecheck` and `npm run test:quiet`; obtain and release a Maestro lease before heavy commands. The controller dispatches QA for the pre-PR full-suite gate. Review each diff with `git diff` and the `reviewer` role before commit. Commits use the AGENTS.md trailers.
- `Tier: pool` means omit a tier override. All tasks use pool. Tasks that share a wave own disjoint files; dependency edges control readiness. Task 3 owns feature-stage CLI/MCP test and adapter changes; Task 4 owns status CLI/MCP test and adapter changes, so they run in separate waves.

## Waves

Wave 1 contains Task 1 only: establish red tests for S1–S8 across the projection, stage, status, and CLI/MCP surfaces. Wave 2 contains Task 2 only: derive the shared audit projection and preserve F2 Markdown rendering. Wave 3 contains Task 3 only: add audit to feature stage and verify CLI/MCP parity. Wave 4 contains Task 4 only: make status async, add audit placement, update every direct caller and existing synchronous test, and verify CLI/MCP status. Wave 5 contains Task 5 only: add and exercise the disposable sign-off seed. After wave 5, run the targeted QA command, typecheck, and the leased full suite; resolve concrete failures before reviewer and QA handoff.

### Task 1. Write failing audit, stage, status, CLI, and MCP tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/feature/audit.test.ts (new), test/feature/surface.test.ts, test/dispatch/status.test.ts, test/cli/feature.test.ts, test/cli/cli.test.ts, test/cli/mcp.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8

Write failing assertions for all eight QA scenarios before touching production. Use `test/helpers/gate.ts` and `test/fixtures/gate-verdict.json` to seed versioned F2 events; extend test-only helpers only if needed, and keep real model/mux/GitHub calls out. Name S1–S8 in the relevant test titles. Test the exact frozen field contract and optional-field omissions: approved, blocked/escalated, failed with `failure_reason` but no critic-only evidence, same-runtime `true` and `false`, human verdict precedence, three gate paths, and stored order. Compare structured outcomes and same-runtime evidence with `renderGateAudit` (S7). Exercise canonical and plain-repository cwd resolution (S1), complete stage audit (S2), and byte-for-byte no-record stage JSON (S3). In `test/feature/surface.test.ts`, add an S1/S3 guard for a PRD ref in a fresh repository without `.maestro/config.yml`: `featureStage` keeps the existing `discover` report, succeeds without opening a store, and emits no `audit` field.

For status, seed two features, sibling runs, and a non-feature run, each with an attempt. Assert unfiltered first-seen deduplication (S4), filtered IDs and `active` first-row-only audit placement (S5), unchanged no-record serialization and machine/throughput fields (S6), and unknown-run rejection after async conversion (S8). Exercise actual CLI and MCP feature-stage/status adapters so both await the same enriched result and preserve existing envelopes (S8). Add explicit store-failure coverage: stage surfaces an explicit audit-store failure, while status preserves base rows without a partial audit. Run `npm run test:file -- test/feature/audit.test.ts test/feature/surface.test.ts test/dispatch/status.test.ts test/cli/feature.test.ts test/cli/cli.test.ts test/cli/mcp.test.ts`; record the red assertions. No `src/` edits or full-suite run in this task.

### Task 2. Derive a shared typed audit from F2 events

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/audit.ts (new), src/feature/gate-doc.ts, src/feature/gate-audit-events.ts (new)
**Covers:** S2, S7

Implement `featureAudit(store, ref): FeatureAudit | undefined` for `hld`, `qa-plan`, and `plan`, using `gateEvents.forGate` with exact repository-relative paths under `ref.folder` (`hld` uses `architecture.md`). Include a gate only after reportable `round` or `human_verdict` evidence; confirm that interpretation against F2 fixtures. Preserve rounds and gates in stored/declared order. Map stored `approve` to `approved`, keep failed rounds failed with `failure_reason`, emit only supported optional fields, carry escalation fields, and let a later human verdict set the current gate verdict without erasing round history. Return `undefined` for no reportable gate; do not parse generated Markdown.

Put pure event normalization and verdict derivation in `src/feature/gate-audit-events.ts` so both `featureAudit` and `renderGateAudit` consume it. Preserve the renderer's escaping, wording, revision and author-revision details, marker behavior, and F2 output. Reject unsupported event versions through the existing store read instead of inventing a verdict. A stored round whose `outcome` is missing or not one of the F2 values (`approve`/`approved`, `blocked`, `failed`) is rejected as an unsupported event rather than projected as approved; as with unsupported versions, stage surfaces the error and status omits the optional audit. Run targeted `test/feature/audit.test.ts` and `test/feature/gate.test.ts` for the `renderGateAudit` regression, then read the failures.

### Task 3. Add the optional audit to feature stage

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Tasks 1, 2
**Files:** src/feature/surface.ts, src/cli/main.ts (feature-stage branch only), src/mcp/tools.ts (feature_stage registration only), test/feature/surface.test.ts, test/cli/feature.test.ts, test/cli/mcp.test.ts (feature_stage assertions only)
**Covers:** S1, S2, S3, S8

Resolve the ref once in `featureStage` and derive the existing stage report. Only when `ref.kind === "feature"`, load the configured shared checkout store, compute `featureAudit`, and close the store in `finally`; PRD refs have `folder: null` and must never open the store or gain an audit. Feature stage never opens or creates a missing shared store. When the store file does not exist, derive the existing report without a gate reader and emit no audit. When the store exists, derive with its gate reader and attach `audit` from stored records alone, whether or not the worktree has `.maestro/config.yml`. Append `audit` as the last property only when `featureAudit` returns a value. Preserve current `refFor` behavior for a non-feature cwd, and surface a store error for an explicitly resolved feature with a configured store rather than returning partial evidence. Keep `deriveStage` synchronous and focused on workflow state. CLI and MCP already call async `featureStage`; verify their JSON/structured responses carry the same optional field without a second projection. Make only the feature-stage adapter adjustments needed by the tests. Run targeted stage, CLI feature, and MCP tests, including `test/feature/scaffold.test.ts` (the existing "fresh PRD branch starts at discover..." regression).

### Task 4. Enrich async status and update all callers

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Tasks 1, 2, 3
**Files:** src/dispatch/status.ts, src/cli/main.ts (status branch only), src/mcp/tools.ts (status registration only), test/dispatch/status.test.ts, test/dispatch/wait.test.ts, test/dispatch/wait-tasks.test.ts, test/dispatch/lease-wait.test.ts, test/dispatch/resume-stop.test.ts, test/dispatch/launch-wait.test.ts, test/dispatch/report.test.ts, test/cli/cli.test.ts, test/cli/mcp.test.ts (status assertions only)
**Covers:** S1, S4, S5, S6, S8

Make `status` return a promise. Keep the existing run, attempt, lease, report, task, machine, and throughput work intact; derive optional audit only for runs that produced rows. Use each run's `cwd` with `refFor(cwd, ctx.env)`, cache resolution by cwd and projection by feature key per call, and suppress only optional enrichment failures. In unfiltered mode append `audits` last with one audit per feature key in first-seen returned-run order; in filtered IDs or `active` mode append `audit` only to the first row for that key. No record means no new property; `ids: []` retains unfiltered behavior. Do not expose `cwd` in `StatusRow` or infer features from tags or controller cwd.

Await status in CLI and MCP, preserving their existing success and error envelopes. Update every direct synchronous test caller listed under Files to await, including unknown-run assertions as rejection assertions; search again for any overlooked `status(` call sites before typecheck. Verify store corruption/unavailability omits optional audit without dropping a base row. Run targeted status and adapter tests, followed by `npm run typecheck`; read failures and resolve them within this task's owned files.

### Task 5. Prepare disposable sign-off data and reset

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Tasks 1, 2, 3, 4
**Files:** .maestro/docs/features/agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status/signoff-seed.sh
**Covers:** S2, S3, S4, S5, S6, S8

Create an idempotent seed script with setup and `--reset`. Create an isolated temporary git repository or disposable worktrees on canonical `feat/<prd>-f<n>-<slug>` branches for two audited features and a no-record feature. Keep the checkout-local `.maestro/maestro.db` inside the disposable repository; set a temporary `MAESTRO_HOME` for lease data. Validate the resolved checkout and store path before every write and refuse a non-local store. Never target the user's checkout, shared store, or lease database. Seed fake runs and attempts for sibling runs in both features plus a plain-repository cwd, then seed F2 `gate_events` with the helper/fixture shapes: approved with findings and same-runtime mark, blocked multi-round escalation, failed round, and human verdict. Capture no-record stage and status JSON baselines for byte comparisons. Print the exact CLI commands, refs, run IDs, and environment for manual sign-off; no credentials, services, ports, real model, mux, or GitHub. `--reset` removes only the script's disposable paths and works on repeated calls. Exercise setup twice and reset twice against the temporary data, then run the QA plan's sign-off commands and compare outputs.

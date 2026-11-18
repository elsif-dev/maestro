# Plan: Audit in session wrapup

**Status:** Draft
**Feature:** F7 Audit in session wrapup (#268)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d54
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/architecture.md@4cb5bd2
**UX:** .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/ux.md@39468b5
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/qa-plan.md@45d6fd4

## Global constraints

- Work test first. Task 1 is alone in wave 1 and writes failing tests for **all** automated QA scenarios S1–S8 before production changes. Later tasks make those assertions pass without weakening them. Preserve the approved PRD, architecture, UX, mockups, and QA plan. F6's `featureAudit` and F2's store events are the audit authority; never infer a verdict from Markdown or change approval authority.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), and `.ts` suffixes on relative imports. Add no dependencies or native modules. Runtime dependencies stay `yaml`, `zod`, and `@modelcontextprotocol/server`; dev dependencies stay `typescript` and `@types/node`. Only `src/config/` and `src/runner/` read `process.env`, with the documented out-of-process OpenCode plugin exception. Pass `env`, clock, and probe through existing interfaces.
- Append exactly one new `{ id, sql }` migration at the end of `src/store/migrations.ts`; never edit, reorder, remove, or reuse an existing migration id or alter `LEGACY_ORDER`. Keep the capture key `(session_id, prepare_seq, path)` and validate stored audit JSON on read. Every prepared path must have a durable terminal capture before any finalize cleanup action. Store/projection errors stop cleanup; only ref-resolution failure, non-feature ref, or no reportable event is a no-prose capture.
- Under the existing session lock, resolve the branch first with `refFor(path, ctx.env)` and use the prepared issue only if that fails. Persist the exact F6 projection and the resolved feature key before removal. Scope capture steps and reads to the prepare sequence; never replace a completed capture on retry. Summary uses only those captures, deduplicates by exact feature key in path order, and adds no bytes when all captures lack audits. Keep CLI/MCP wrapup response shapes unchanged.
- Use disposable checkout-local SQLite, temporary home and `MAESTRO_HOME`, fake git/mux/tracker/run dependencies, and real F2 event fixtures for tests and sign-off data. Never call a real model CLI or real cmux/herdr session in tests. The seed must guard its marker-owned temp root, reject symlinks and non-local database paths, be idempotent, and make `--reset` delete only that root. Do not touch the user's shared store or lease database.
- Run targeted tests with `npm run test:file -- <files>` (never bare `node --test`), then `npm run typecheck` and `npm run test:quiet`; read command output. Acquire and release a Maestro lease around heavy commands. The controller dispatches QA on the cheapest cloud tier for the pre-PR full-suite gate. Review each diff with `git diff` and the `reviewer` role before commit; use AGENTS.md commit trailers.
- `Tier: pool` means no tier override. Tasks sharing a wave own disjoint files. Task 1 owns the initial test edits, and later tasks may extend only their named test files while resolving the red assertions. Production tasks are sequenced where they share `src/session/wrapup.ts`.

## Waves

Wave 1 contains Task 1 only: write and run red S1–S8 tests. Wave 2 contains Task 2 only: add the append-only capture migration and typed store API. Wave 3 contains Task 3 only: implement the finalize-start capture barrier and retry/ref behavior. Wave 4 contains Task 4 only: format captured audits and wire the summary read. Wave 5 contains Tasks 5 and 6: independently prepare disposable sign-off data and update setup documentation. After wave 5, run the targeted tests, typecheck, and leased full suite, resolve concrete failures, then hand off for reviewer and QA gates.

### Task 1. Write failing tests for every F7 scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/session/wrapup.test.ts, test/session/kickoff.test.ts, test/store/migrations.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8

Add named S1–S8 assertions before editing `src/`. Extend existing fake git/mux/tracker and temporary-store fixtures so they expose the order of capture, stop, close, commit and remove without invoking live services. S1 proves all paths capture before the first cleanup action and an escalated audit remains in the summary after removal. S2 compares no-record output byte-for-byte with the current `buildSummary` result, including fallback lines and blank lines. S3 proves exact feature-key attribution and first-path deduplication. S4 covers a nonzero and end cursor, retries after changed F2 events, a committed row with a started step, failed store/projection reads, and a newer prepare sequence. S5 covers branch-first resolution, issue fallback through a fake tracker, unresolved and non-feature paths. S6 compares the approved text frames and checks Markdown escaping and newline flattening for every untrusted field. S7 checks a single appended migration, unchanged prior ids, old session readability, and persisted row round-trip. S8 covers kickoff's nonempty and empty prepared sets through prepare/finalize/summary. Run `npm run test:file -- test/session/wrapup.test.ts test/session/kickoff.test.ts test/store/migrations.test.ts`; record the relevant red failures. No `src/` edits or full-suite run in this task.

### Task 2. Persist typed session audit captures

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts, test/store/migrations.test.ts
**Covers:** S4, S7

Append a uniquely named `session_audit_captures` migration with primary key `(session_id, prepare_seq, path)`, nullable `feature_key` and `audit_json`, and capture state/reason. Add typed `Store.session` capture write/read operations that return rows in path order, scope by session and prepare sequence, enforce `audit.feature_key === feature_key`, and validate JSON when read. Keep `none` and `resolution-failed` rows explicit, with neither key nor audit. Use an upsert constrained to the primary key; do not change a completed snapshot. The finalize task may use `Store.tx` to persist a row and mark its step done atomically, or reconcile a committed row from a started step; either path must make a done step imply a durable row. Cover reopen, old-session migration, invalid stored JSON and the append-only invariant. Run `npm run test:file -- test/store/migrations.test.ts` and read the result.

### Task 3. Capture the full prepared snapshot before finalize cleanup

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Tasks 1, 2
**Files:** src/session/wrapup.ts (finalize path only), test/session/wrapup.test.ts (capture assertions), test/session/kickoff.test.ts
**Covers:** S1, S4, S5, S8

After finalize validates the session, prepare sequence and outcomes, traverse **every** prepared row in stable path order under the existing lease, before `finalizeWorktree` or any stop/close/commit/remove action. Run this barrier on every invocation, including `cursor > 0` and `cursor == worktrees.length`; the cursor controls cleanup only. Use `audit-capture:<prepareSeq>` steps keyed by path and the Task 2 store API. Reconcile a durable row before re-projecting a started step; leave a completed row untouched even if gate events later change. If capture consumes the call budget, return `{ done: false, next: originalCleanupCursor, results: {} }` without cleanup. Resolve the branch first; only on failure attempt the prepared issue through `refFor`. Persist exact `featureAudit(ctx.store, ref)` JSON for a feature. Record explicit `none` or `resolution-failed` rows for no audit, non-feature or failed resolution. A store/projection error must stop before cleanup, while the lock is released in `finally`. Keep current finalize response shape. Run `npm run test:file -- test/session/wrapup.test.ts test/session/kickoff.test.ts` and read failures.

### Task 4. Render captured audits in the session summary

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Tasks 1, 2, 3
**Files:** src/session/audit-summary.ts (new), src/session/summary.ts, src/session/wrapup.ts (summary path only), test/session/wrapup.test.ts (summary assertions)
**Covers:** S1, S2, S3, S6, S8

Implement a small pure formatter over the F6 `FeatureAudit` shape. Keep gate order `hld`, `qa-plan`, `plan`, stored round order, current verdict, optional same-runtime and failed-round fields, findings, strongest objections, human path/verdict, and the full escalation after round history. Flatten line breaks and escape Markdown control characters in feature keys and untrusted text. Add optional captured-audit input to `buildSummary`, group non-null audits by exact `feature_key`, select the first path-ordered row, and insert `## Plan-gate audits` immediately after `## Worktrees` before issue/PR activity. With no audits, do not alter any `lines` insertion or the final `lines.join("\n") + "\n"` bytes. Make `wrapupSummary` read only `(sessionId, marker.prepareSeq)` captures, never the live worktree or live F2 events; fail before writing if a capture read or JSON validation fails. Keep `writeSummary`, digest, and CLI/MCP response behavior intact. Compare generated Markdown with the approved frames as presentation guides and the pre-change function as the no-audit byte oracle. Run `npm run test:file -- test/session/wrapup.test.ts test/session/kickoff.test.ts` and read the result.

### Task 5. Build disposable sign-off seed and reset

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Tasks 1, 2, 3, 4
**Files:** .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/signoff-seed.sh (new), .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/signoff-seed.ts (new)
**Covers:** S1, S2, S3, S6

Mirror F6's wrapper/helper pattern: a fixed marked temp root, physical-path and symlink checks, a disposable local checkout, temporary home and `MAESTRO_HOME`, idempotent setup, and guarded `--reset`. Reject any database path outside that checkout before writes and never target the user's shared store. Seed real F2 events and capture rows for approved HLD with non-blocking finding/same-runtime, escalated plan with author/critic positions/open blocking findings/strongest objection, two feature keys, duplicate worktrees for one key, no-record feature, issue-fallback and unresolved paths, plus Markdown metacharacters/newlines. Use fake git, mux, tracker and run behavior to make S1, S2, S3 and S6 reachable without credentials, live model, mux or network. Preserve a real pre-audit `buildSummary` byte baseline for the no-record case. Print exact commands, session IDs, paths, expected summary locations and comparison steps for the coordinating person. Exercise setup twice and reset twice; inspect the generated Markdown and compare the no-audit bytes.

### Task 6. Document the new wrapup summary section

**Role:** tech-writer
**Tier:** pool
**Wave:** 5
**Depends on:** Task 4
**Files:** docs/setup.md
**Covers:** S1, S2, S3, S6

Update the existing session kickoff/wrapup section to explain that finalize captures F2 audits before worktree removal and summary adds `## Plan-gate audits` after Worktrees only when a reportable capture exists. State exact feature-key attribution, duplicate-worktree deduplication, escalation details, and unchanged no-audit output. Explain that an unresolved ref contributes no audit and that a store/projection failure stops capture or summary rather than emitting partial evidence. Keep the established CLI/MCP command examples and response contract accurate; do not add a new flag or imply a live service is needed. Check the prose against the approved UX frames and implemented behavior.

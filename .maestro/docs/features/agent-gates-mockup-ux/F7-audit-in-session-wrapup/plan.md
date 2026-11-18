# Plan: Audit in session wrapup

**Status:** Approved
**Feature:** F7 Audit in session wrapup (#268)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d54
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/architecture.md@4cb5bd2
**UX:** .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/ux.md@39468b5
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/qa-plan.md@45d6fd4

## Global constraints

- Work test first. Task 1 is alone in wave 1 and writes failing tests for **all** automated QA scenarios S1–S8 before production changes. Later tasks make those assertions pass without weakening them. Preserve the approved PRD, architecture, UX, mockups, and QA plan. F6's `featureAudit` and F2's store events are the audit authority; never infer a verdict from Markdown or change approval authority.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), and `.ts` suffixes on relative imports. Add no dependencies or native modules. Runtime dependencies stay `yaml`, `zod`, and `@modelcontextprotocol/server`; dev dependencies stay `typescript` and `@types/node`. Only `src/config/` and `src/runner/` read `process.env`, with the documented out-of-process OpenCode plugin exception. Pass `env`, clock, and probe through existing interfaces.
- Append exactly one new `{ id, sql }` migration after `2026-11-16-feature-gate-events` at the end of `src/store/migrations.ts`; never edit, reorder, remove, or reuse an existing migration id or alter `LEGACY_ORDER`. The existing migration test pins gate events as last and must select it by id before F7 appends a new last entry. Keep the capture key `(session_id, prepare_seq, path)` and validate stored audit JSON on read. Every prepared path must have a durable terminal capture before cleanup. Store/projection errors stop cleanup; only resolution failure, a PRD/task/non-feature ref, or no reportable event is a no-prose capture.
- Under the existing session lock, resolve the branch first with `refFor(path, ctx.env)` and use the prepared issue only if that fails. Accept only a true F-number feature: `currentRef` and `resolveIssueRef` can return T-number task refs with `kind: "feature"` and a folder. Persist the exact F6 projection and resolved feature key before removal. Scope capture steps and reads to the prepare sequence; never replace a completed capture on retry. Summary uses only those captures, deduplicates by exact feature key in path order, and adds no bytes when all captures lack audits. Keep CLI/MCP wrapup response shapes unchanged.
- Use disposable real Git checkout/worktrees, checkout-local SQLite, temporary home and `MAESTRO_HOME`, fake mux/run behavior, and real F2 event fixtures. `refFor` uses real Git through `featureRoot` / `findMainCheckout`; issue fallback calls the configured GitHub tracker through `gh`. The existing wrapup fixture's `feat/a` branches and hand-rolled store without `gateEvents` cannot exercise this path. Use canonical `feat/<prd>-fN-<slug>` branches from `auditWorld` / `initRepo` and `fakeGh` on `ctx.env.PATH` with GitHub tracker config only for issue fallback. Never call a real model CLI or real cmux/herdr session in tests. The seed must guard its marker-owned OS-temp root, reject symlinks and non-local database paths, be idempotent, and make `--reset` delete only that root. Do not touch the user's shared store or lease database.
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

Add named S1–S8 assertions before editing `src/`; do not import a capture API or formatter module that does not exist yet. For S1, S3, S5, S6 and nonempty S8, build a disposable repository using `initRepo`, a PRD, and canonical feature branches/worktrees. `auditWorld`, `seedComplete`, `seedBeta`, and `test/helpers/gate.ts` provide real F2 events and a store with `gateEvents`; `openStore` on temporary SQLite is an equivalent store. Add `fakeGh` on `ctx.env.PATH` and `issue_tracker: { kind: github, repo: o/r }` only for the issue-numbered fallback row. Keep `deps.mux` fake and log capture, stop, close, commit and remove in order. The old hand-rolled fixture may continue to cover legacy cleanup, but cannot prove audit capture.

S1 proves every prepared path captures before the first cleanup action and an escalated audit remains after removal. S2 freezes a **literal** body produced by the current `buildSummary` on a fixed fixture, including `## Worktrees`, exact blank lines, `tracker not configured`, and `PR client not configured`; assert byte equality against that literal before and after implementation. This S2 assertion is intentionally green in the red-test wave. S3 proves exact feature-key attribution and first-path deduplication. S4 covers nonzero and end cursors, changed F2 events on retry, committed-row/started-step reconciliation, store/projection errors, and prepare-sequence isolation; expire the fake clock during capture, assert no stop/close/commit/remove and `next: "0"` when the original cursor was omitted, then retry to finish remaining captures without replacing completed rows. S5 proves branch-first resolution, issue fallback, unresolved and PRD/task refs (`T57`-style refs have `kind: "feature"` but must yield no audit). S6 asserts the approved architecture's labels and order through `buildSummary` and `wrapupSummary`: section immediately after Worktrees, one heading per exact feature key, hld/qa-plan/plan gate order, round and finding/objection labels, escalation after rounds, optional human verdict/reason/path after rounds, and no invented same-runtime mark on a failed round. Assert escaping and newline flattening for finding, objection, reason, author position, critic position, and feature key. Do not byte-compare illustrative mockup frames; their example removal annotation is not emitted by `outcomeLabel`. S7 selects the existing gate-event migration by id, asserts it immediately precedes one new last migration, confirms uniqueness and absence from `LEGACY_ORDER`, and checks earlier ids unchanged plus old session readability and capture round-trip. S8 covers kickoff's nonempty and empty prepared sets through prepare/finalize/summary. Run `npm run test:file -- test/session/wrapup.test.ts test/session/kickoff.test.ts test/store/migrations.test.ts`; record red failures for new behavior and the green frozen S2 baseline. No `src/` edits or full-suite run in this task.

### Task 2. Persist typed session audit captures

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts, test/store/migrations.test.ts
**Covers:** S4, S7

Append a uniquely named `session_audit_captures` migration with primary key `(session_id, prepare_seq, path)`, nullable `feature_key` and `audit_json`, and capture state/reason. Add typed `Store.session` capture write/read operations that return rows in path order, scope by session and prepare sequence, enforce `audit.feature_key === feature_key`, and validate JSON when read. Keep `none` and `resolution-failed` rows explicit, with neither key nor audit. Insert with `ON CONFLICT (session_id, prepare_seq, path) DO NOTHING` so retry cannot overwrite a completed snapshot. Task 3 writes the row inside the `step()` action before `stepDone`, and reconciles a committed row when the step is `started`; a `done` step without a durable row is an error, never success. Update the existing gate-event migration test to select that migration by id rather than `at(-1)`, assert the single new migration immediately follows it and is last, and keep all prior ids and `LEGACY_ORDER` unchanged. Cover reopen, old-session migration, invalid stored JSON and the append-only invariant. Run `npm run test:file -- test/store/migrations.test.ts` and read the result.

### Task 3. Capture the full prepared snapshot before finalize cleanup

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Tasks 1, 2
**Files:** src/session/wrapup.ts (finalize path only), test/session/wrapup.test.ts (capture assertions), test/session/kickoff.test.ts
**Covers:** S1, S4, S5, S8

After finalize validates the session, prepare sequence and outcomes, traverse **every** prepared row in stable path order under the existing lease, before `finalizeWorktree` or any stop/close/commit/remove action. Run this barrier on every invocation, including `cursor > 0` and `cursor == worktrees.length`; the cursor controls cleanup only. Use `audit-capture:<prepareSeq>` steps keyed by path and the Task 2 store API. Write each row inside the `step()` action before `stepDone`. On a `started` step, reconcile from a committed row without calling `featureAudit` again; on a `done` step, verify its row exists. Leave completed rows untouched even if gate events later change. Check the budget **before** the cleanup for-loop (the current loop would still process its first cursor row when already expired). If capture uses the budget, return `{ done: false, next: String(originalCursor), results: {} }`, using `"0"` when omitted, with no cleanup.

Resolve the branch first; only if `refFor(path, ctx.env)` throws, try `refFor(path, ctx.env, issue)`. Treat failed resolution on both paths as `resolution-failed` and continue. Call `featureAudit` only for a true F-number feature with `kind: "feature"` and a folder; a task id beginning `T`, PRD or other non-feature gets `none` with no key or audit. An undefined projection also gets `none`. Persist the exact projection otherwise. A store error or `featureAudit` throw aborts before cleanup, while the lock is released in `finally`. Keep current finalize response shape. Run `npm run test:file -- test/session/wrapup.test.ts test/session/kickoff.test.ts` and read failures.

### Task 4. Render captured audits in the session summary

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Tasks 1, 2, 3
**Files:** src/session/audit-summary.ts (new), src/session/summary.ts, src/session/wrapup.ts (summary path only), test/session/wrapup.test.ts (summary assertions)
**Covers:** S1, S2, S3, S6, S8

Implement a small pure formatter over the F6 `FeatureAudit` shape. Keep gate order `hld`, `qa-plan`, `plan`, stored round order, current verdict, optional same-runtime and failed-round fields, findings, strongest objections, human verdict/reason/path **after** rounds, and the full escalation after round history. Do not invent a same-runtime mark for a failed round. Flatten line breaks and escape Markdown control characters in feature keys and untrusted text. Add optional captured-audit input to `buildSummary`, group non-null audits by exact `feature_key`, select the first path-ordered row, and insert `## Plan-gate audits` immediately after `## Worktrees` before issue/PR activity. With no audits, do not alter any `lines` insertion or the final `lines.join("\n") + "\n"` bytes; use Task 1's fixed literal body as the byte oracle. Make `wrapupSummary` read only `(sessionId, marker.prepareSeq)` captures, never the live worktree or live F2 events. If a nonempty prepared set has any path without a terminal capture for that session and sequence, or a capture read/JSON validation fails, throw before `writeSummary` and leave the summary step unfinished. An empty prepared set still writes the frozen no-audit body. Keep `writeSummary`, digest, and CLI/MCP response behavior intact. Use approved frames only as presentation guides; do not byte-compare their illustrative values. Run `npm run test:file -- test/session/wrapup.test.ts test/session/kickoff.test.ts` and read the result.

### Task 5. Build disposable sign-off seed and reset

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Tasks 1, 2, 3, 4
**Files:** .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/signoff-seed.sh (new), .maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/signoff-seed.ts (new)
**Covers:** S1, S2, S3, S6

Mirror F6's wrapper/helper pattern: a fixed marker-owned root under the OS temp dir, physical-path and `lstat` symlink checks, a disposable local checkout from `initRepo`, temporary home and `MAESTRO_HOME`, idempotent setup, and guarded `--reset` **only in the shell wrapper after the marker matches**. Put SQLite only inside that root and checkout. Reject any realpath outside the root, any overlap with `~/.maestro`, `~/.maestro/leases.db` or the source checkout's `.maestro/maestro.db`, and non-local or unverified mounts using the mount classification approach in `assertMount` in `src/lease/db.ts`. No `.maestro/signoff/*.local.json` or account fixture is needed.

Seed **F2 events, a session marker, prepared rows and removable worktrees only**; do not seed capture rows or `audit-capture:*` steps, since done steps would bypass S1's barrier. Use canonical feature worktrees with `seedComplete`/`seedBeta` or equivalent real F2 events for approved HLD with non-blocking finding/same-runtime, escalated plan with author/critic positions/open blocking findings/strongest objection, two feature keys, duplicate worktrees for one key, no-record feature, issue-fallback and unresolved paths, plus Markdown metacharacters/newlines. Use `noneMux` and `fakeGh` on the test environment's `PATH` for issue fallback; other git/mux/run effects remain fake and logged. Run the actual finalize barrier and summary from that prepared state without credentials, live model, mux or network. Call `buildSummary` without audit input on a fixed no-record fixture and store those baseline bytes under the temp root. Print exact commands, session IDs, paths, expected summary locations and comparison steps for the coordinating person. Exercise setup twice and reset twice; inspect the generated Markdown and compare the no-audit bytes.

### Task 6. Document the new wrapup summary section

**Role:** tech-writer
**Tier:** pool
**Wave:** 5
**Depends on:** Task 4
**Files:** docs/setup.md
**Covers:** S1, S2, S3, S6

Update the existing session kickoff/wrapup section to explain that finalize captures F2 audits before worktree removal and summary adds `## Plan-gate audits` after Worktrees only when a reportable capture exists. State exact feature-key attribution, duplicate-worktree deduplication, escalation details, and unchanged no-audit output. Explain that an unresolved ref contributes no audit and that a store/projection failure stops capture or summary rather than emitting partial evidence. Keep the established CLI/MCP command examples and response contract accurate; do not add a new flag or imply a live service is needed. Check the prose against the approved UX frames and implemented behavior.

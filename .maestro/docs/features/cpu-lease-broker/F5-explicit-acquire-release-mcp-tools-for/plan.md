# Explicit acquire/release MCP tools build plan

**Status:** Approved
**Feature:** F5 Explicit acquire/release MCP tools for agents (#190)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66
**Architecture:** .maestro/docs/features/cpu-lease-broker/F5-explicit-acquire-release-mcp-tools-for/architecture.md@3ad0001
**UX:** .maestro/docs/features/cpu-lease-broker/F5-explicit-acquire-release-mcp-tools-for/ux.md@db3270c
**QA plan:** .maestro/docs/features/cpu-lease-broker/F5-explicit-acquire-release-mcp-tools-for/qa-plan.md@7d3bbeb

## Global constraints

- Work test first. Task 1 alone writes failing tests for every automated QA scenario S1–S12 before production changes. Later tasks make those assertions pass; do not weaken them to fit an implementation. S13 is a manual review of the committed, repeatable scripted transcript, not an automated QA scenario.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), relative imports ending in `.ts`, no new runtime or dev dependencies. Only `src/config/` and `src/runner/` read `process.env` (apart from the existing out-of-process OpenCode entry point). Pass `env`, clock, host probe, and process identity through explicit dependencies. Automated tests use temp fixtures, fake clock/probe/processes and never call a real model CLI or real cmux/herdr session. Run targeted tests with `npm run test:file -- <files>`, never bare `node --test`; run `npm run test:quiet` after the code tasks and read its totals and failures. Run `npm run typecheck` for source changes.
- Preserve the approved PRD, architecture, UX descriptions, response fields, exact error strings and queue semantics. MCP acquire/poll/cancel/release are immediate database operations; no call waits for capacity. A queued explicit row expires before promotion. Keep prefix lookup, admission, waiter timeout, release, and run status behavior unchanged. Do not set a hosted worker's persisted status to `waiting_lease`; F7 owns the status/wait overlay.
- The lease schema upgrade is for the independent `leases.db`: keep `PRAGMA user_version=1` as the major and record additive revision 2 in `lease_meta`; it is not a `src/store/migrations.ts` migration. Do not edit that file for F5. If a `maestro.db` migration becomes necessary, append a new `{ id, sql }` entry after F3's `2026-11-10-command-samples`, without editing, reordering, removing, or reusing an id. The v1 upgrade must preserve prefix ids, keep main's v1 code working, and fail closed on unsupported newer majors before any write pragma.
- F3 (#188, PR #208, in the merge queue) rewrites `src/lease/size.ts` for history-backed sizing. Before Task 3 touches that file, merge `origin/main` if F3 has landed. If it has not, implement `sizeExplicit(command, checkout, reader)` against current default sizing behind the same signature, then have the controller re-check and integrate the F3 reader after F3 merges before claiming history-backed sizing or finishing F5. Never copy F3's sample store into `leases.db` or change prefix's max-of-sequential-commands rule. If the merge brings test or source conflicts, resolve them before running the final suite.
- F6 (#191) is in a sibling worktree and relies on the exact v2 row shape in architecture Interfaces. Tell the controller before changing that shape or its redaction contract. Active rows only are visible to F6; `owner_key` and `proof` never appear in tool responses or summaries. F7 follows F5's explicit `run_id`, `state`, `enqueued_at`, and queue-order contract.
- Use `Tier: pool` to let routing choose the runtime. Tasks in the same wave have disjoint Files lists and no dependency on one another. The controller reviews each diff with `git diff` and the reviewer role. Code, tests, `plugin/skills/` prose, and the sign-off script belong to `dev`; `tech-writer` edits only `docs/`.

## Waves

Wave 1 is Task 1 alone. Wave 2 has independent lease DB, sizing, guidance, and setup documentation tasks. Wave 3 integrates the database and sizing behind one shared explicit-lease service. Wave 4 registers the service on both MCP servers with injected process identity. Wave 5 builds and runs the sign-off transcript after both registrations work. Dependencies, rather than wave numbers alone, determine readiness.

### Task 1. Write failing tests for every automated scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/lease/db.test.ts, test/lease/explicit-db.test.ts, test/lease/size.test.ts, test/lease/explicit.test.ts, test/lease/admission.test.ts, test/mcp/lease-tools.test.ts, test/inbox/framing.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12

Create named `F5 S<n>` cases for every S1–S12 in the QA plan, including the paired file checks specified there. Keep the QA plan's scenario mapping: `test/lease/explicit-db.test.ts` supplies DB-only assertions for S1–S6 and S8–S10, while `test/lease/explicit.test.ts` supplies service assertions for those same scenarios. Split tests by owning module so an ESM import failure in an unimplemented service or MCP registration does not prevent DB or sizing tests from loading. In `test/lease/db.test.ts`, seed a real v1 temp database and assert transactional v2 upgrade, retained prefix ids and behavior, fresh v2 creation, and newer-format fail-closed behavior (S7); do not statically import a missing new export into this existing F1 test file. In `test/lease/explicit-db.test.ts`, pin grant/queue position, poll and receipts, cancel/release errors and retries, active identity deduplication and distinct identities, holder reclaim and PID reuse, pressure queueing, too-wide/unknown-threshold no-row errors, expiry before promotion, and seven-day pruning. In `test/lease/size.test.ts`, pin normalized command identity, per-checkout history/default sizing, and exactly one explicit command (S8–S9). In `test/lease/explicit.test.ts`, test the same observable outcomes through the service without importing MCP modules. In `test/mcp/lease-tools.test.ts`, use two linked/in-memory MCP sessions with fake token/run/attempt, process identity, clock and probe to assert S1, S5, S6, S11 and S12: owner isolation, live-attempt/parent attribution, strict schemas, exact four approved descriptions on both servers, structured results, MCP tool errors, no `owner_key` or `proof` leakage, and controller skill guidance. In `test/inbox/framing.test.ts`, check the emitted worker prompt for S12. Add S9 known-pressure assertions to `test/lease/admission.test.ts` without changing existing F1/F2 expectations. Do not edit production files. Run `npm run test:file -- test/lease/db.test.ts test/lease/explicit-db.test.ts test/lease/size.test.ts test/lease/explicit.test.ts test/lease/admission.test.ts test/mcp/lease-tools.test.ts test/inbox/framing.test.ts`; report the red inventory by scenario and file. A missing ESM export may fail a new file at load time, so do not claim each assertion in that file ran until its owning implementation lands. Existing F1/F2 tests remain green.

### Task 2. Upgrade the lease database and add explicit transactions

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/lease/db.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10

Create fresh v2 directly and upgrade v1 under the existing `BEGIN IMMEDIATE`/busy retry. Rebuild `lease` with `AUTOINCREMENT`, the architecture's exact columns/CHECK constraints and partial unique indexes; copy v1 rows as prefix with their ids. Add `explicit_receipt(lease_id, owner_key, terminal_state, ended_at)`. Keep prefix APIs and key paths stable. Add explicit admit/poll/cancel/release and owner cleanup operations that check `(id, owner_key)` inside the transaction; unknown and foreign ids share `lease unavailable to this owner`. Order reclaim, queued-expiry, receipt pruning, promotion, active-identity lookup, and insertion atomically. Dead explicit rows get `reclaimed` receipts; queued rows past `wait_until` get `expired` receipts before any promotion; terminal receipts last seven days and never contribute to capacity. Repeated owner cancel/release returns the corresponding receipt. A cancel of a grant and release of a queue return the approved next-action errors. For explicit admit, compute `effectiveThreshold(cap, readSnapshot(deps.hostProbe).cores)` directly first; if it is undefined, return `lease threshold unknown` with no row before calling the shared admission predicate. `admissionChoice` returns `queue` for both unknown threshold and known pressure, so its result alone cannot distinguish them. Preserve F2's shared predicate for known-threshold grant/queue and F4's priority ordering; too-wide requests also insert no row. Prefix rows never get receipts or explicit expiry. Keep this as one task, but the controller may split cancel/release/receipt pruning into a follow-up task if the worker struggles, with an explicit dependency and disjoint wave/file ownership. Run `npm run test:file -- test/lease/db.test.ts test/lease/explicit-db.test.ts` and `npm run typecheck`; `test/lease/explicit.test.ts` remains red until Task 6.

### Task 3. Add explicit command sizing

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/lease/size.ts
**Covers:** S8, S9

Apply the F3 sequencing rule in Global constraints before editing. Export `sizeExplicit(command, checkout, reader)` with F3's normalized command and per-checkout history/default width and RSS. Return exactly one persisted command `{ kind: "explicit", command: normalized }`; reject an empty normalized command. Do not add `explicit` to `sizePrefix`'s setup/prepare/test sequence or its maximum rule. If F3 has not landed, use the existing default pair behind the same adapter signature and leave the controller an explicit F3 integration gate. Run `npm run test:file -- test/lease/size.test.ts` and `npm run typecheck`; `test/lease/explicit.test.ts` remains red until Task 6.

### Task 4. Put lease guidance in agent instructions

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** plugin/skills/maestro-dispatch/SKILL.md, src/inbox/framing.ts
**Covers:** S12

Add the approved acquire-before-command, no execution while queued, poll/cancel, run once after grant, release on success or failure, lost-response retry, and no nested waiting sequence to controller skill prose and `ROLE_PREAMBLE`. Preserve existing framing and shared prompt generation. Run `npm run test:file -- test/inbox/framing.test.ts` and `npm run typecheck`; MCP registration cases remain red until Task 7.

### Task 5. Document operation of explicit tools

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** S12

Extend the existing host-side command leases section with the four-tool sequence and the documented controller-session limitation: normal MCP close best-effort clears that owner's rows, but a crashed server may leave a row until its captured parent dies, and a new session cannot operate the old id. Point operators to the queued `lease_position`/`lease_wait_s`, terminal receipt outcomes, and the configured `lease_max_wait_s`; do not claim F7's run-level overlay ships with F5. Describe this release's behavior without duplicating the full UX descriptions. No source or test edits.

### Task 6. Build the shared explicit-lease service

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 3
**Files:** src/lease/explicit.ts
**Covers:** S1, S2, S3, S4, S5, S6, S8, S9, S10

Provide one service for both MCP registrations. Its injected owner resolver supplies verified owner key, checkout, `run_id`/attempt when worker-owned, and long-lived holder `(pid, procStart, boot id)`; it never trusts caller-supplied checkout, width, priority, or owner. Normalize and size a command through Task 3's adapter. The explicit path must call `effectiveThreshold(cap, readSnapshot(probe).cores)` first and return `lease threshold unknown` without inserting a row when undefined; only then use the shared admission predicate for known-threshold grant/queue. `admissionChoice` collapses unknown threshold and known pressure into `queue`, so do not infer the error from that result. Map DB outcomes to `{ lease_id, state, lease_position?, lease_wait_s? }` or the approved terminal/error shapes. Only queued results include position and one-decimal elapsed wait. Re-resolve owner on every poll/cancel/release; require worker token validity before row lookup. Keep the service free of direct `process.env` reads and short-lived handler PID ownership. Run `npm run test:file -- test/lease/explicit.test.ts` and `npm run typecheck`.

### Task 7. Register four tools on both MCP servers

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 6
**Files:** src/mcp/tools.ts, src/mcp/worker.ts, src/mcp/server.ts
**Covers:** S1, S5, S6, S11, S12

Register `lease_acquire`, `lease_poll`, `lease_cancel`, and `lease_release` on both servers with the four descriptions from architecture Interfaces copied verbatim, strict object schemas, `{command: string}` and positive safe integer `{lease_id}` inputs, structured success results, and MCP tool errors. Controller creation mints a random session owner, captures `process.ppid` once at startup, derives `controllerCheckout(cwd)` once, and verifies start token and boot id through an injected process-identity provider. Production may read `process.ppid` at the MCP entry point; tests inject parent identity. Worker calls resolve `MAESTRO_RUN_TOKEN` on every operation through `resolveToken`, read the stored live run and active attempt PID/start from `Store`, and verify holder liveness. Hook normal controller server close for best-effort owner cleanup without exposing ownership secrets. In `src/mcp/server.ts`, `runStdio` currently assigns `server.server.onclose = () => resolve()` directly; chain owner cleanup with that resolver rather than overwriting either handler, so stdio shutdown still completes. Run `npm run test:file -- test/mcp/lease-tools.test.ts` and `npm run typecheck`, then `npm run test:quiet` and read the full-suite result. Task 4's guidance must be complete before the full-suite gate because the MCP S12 test also checks controller skill text. Before claiming history-backed sizing, satisfy the F3 integration gate in Global constraints.

### Task 8. Build the repeatable S13 sign-off transcript

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 7
**Files:** scripts/f5-signoff.ts
**Covers:** S13

Create a committed, idempotent `node scripts/f5-signoff.ts` script that uses two real MCP server instances over linked/in-memory SDK transport, a temporary `MAESTRO_HOME` and checkout, `MAESTRO_LEASE_CAPACITY=1` in both server configurations, fake `load1=0`/ample memory, fake clock and injected holder identities. Print readable calls, JSON results, errors and state changes. Assert A grant, B queue at position 1 and queued poll, A release and B promotion/release, cancellation receipt, same-identity retry, double release, identical foreign/unknown errors, and dead-holder reclaim on poll. Exit non-zero on any mismatch and clean all temporary files and both sessions in `finally`, including failure. Do not start a real model CLI or mux. Run `node scripts/f5-signoff.ts` twice to verify repeatability, compare the transcript to `ux.md` and its relevant mockups, then rerun `npm run test:quiet` if this task required source changes (none planned).

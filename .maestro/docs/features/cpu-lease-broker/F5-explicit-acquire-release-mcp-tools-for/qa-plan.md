# QA Plan: Explicit acquire/release MCP tools for agents
**Status:** Approved
**Feature:** F5 Explicit acquire/release MCP tools for agents (#190)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | `lease_acquire` returns promptly with an immediate grant or queued response and machine-wide position/wait fields; queued work does not block the MCP call or run the command before grant. | AC1 | automated | n | `test/mcp/lease-tools.test.ts` — acquire is non-blocking and returns grant or queued schema; `test/lease/explicit.test.ts` — queued admission position and wait |
| S2 | `lease_poll` reports queued then granted, and reports retained cancelled, expired, and reclaimed terminal receipts without granting terminal work. | AC2 | automated | n | `test/lease/explicit.test.ts` — poll state and explicit terminal receipts |
| S3 | Cancelling an owned queued lease removes it before promotion, and polling its id returns the cancelled receipt; cancelling a grant errors with the exact next-action message. | AC3 | automated | n | `test/lease/explicit.test.ts` — cancel queue removal, receipt retry, and granted-state error |
| S4 | Releasing an owned grant immediately frees capacity, returns released, and repeated release/poll safely returns the receipt; releasing a queued lease errors with the exact next-action message. | AC4 | automated | n | `test/lease/explicit.test.ts` — release promotion and idempotent receipt |
| S5 | Worker token/run ownership and controller MCP-session ownership authorize only their own ids; foreign and unknown ids produce the identical `lease unavailable to this owner` tool error, including after reclaim/receipt lookup. | AC5 | automated | n | `test/mcp/lease-tools.test.ts` — worker token and controller session owner isolation; `test/lease/explicit.test.ts` — foreign and unknown ids share exact error |
| S6 | A dead worker attempt PID or dead controller parent PID is reclaimed using `(pid, procStart, boot id)`; a reused PID with a different start token is considered dead and yields a reclaimed receipt. | AC6 | automated | n | `test/lease/explicit.test.ts` — worker and controller holder reclaim including PID reuse; `test/mcp/lease-tools.test.ts` — holder identity comes from live attempt/parent |
| S7 | A v1 lease DB gains the additive minor-2 shape at user_version 1, preserving prefix rows and behavior; main's v1 code keeps working on it, and newer majors fail closed. | F5 | automated | n | `test/lease/db.test.ts`, `test/lease/mixed-version.test.ts` — upgrade, fresh DB, frozen v1 compatibility, mixed capacity and format guard |
| S8 | Same-owner acquire retry for the same checkout and normalized command returns the same active id/state and creates one row; distinct command identities can hold distinct rows and consume capacity independently. | F5 | automated | n | `test/lease/explicit.test.ts` — identity idempotency and distinct identities |
| S9 | Too-wide requests and unknown effective thresholds return their exact errors and insert no lease or receipt row; ordinary known load/memory pressure queues. | F5 | automated | n | `test/lease/explicit.test.ts` — too-wide and threshold-unknown no-row outcomes; `test/lease/admission.test.ts` — pressure queues |
| S10 | An explicit queued row past `wait_until` expires before a newly available slot can promote it; expiry receipt and seven-day receipt pruning behave at their clock boundaries. | F5 | automated | n | `test/lease/explicit.test.ts` — expiry-before-promotion and receipt retention boundary |
| S11 | Both controller and worker MCP registrations expose identical strict input schemas, result shapes, and the four exact approved UX descriptions; errors render as MCP tool errors. | F5 | automated | n | `test/mcp/lease-tools.test.ts` — controller/worker registration contract and exact descriptions |
| S12 | Controller guidance in `plugin/skills/maestro-dispatch/SKILL.md` and worker `ROLE_PREAMBLE` in `src/inbox/framing.ts` instruct acquire-before-command, no command while queued, poll/cancel, run once after grant, release after success/failure, retry recovery, and no nested waiting; generated worker prompts contain the preamble. | F5 | automated | n | `test/inbox/framing.test.ts` — worker lease guidance in generated prompt; `test/mcp/lease-tools.test.ts` — controller skill and exact sequence guidance |
| S13 | A dev-built script runs two real MCP server instances over an in-memory or linked MCP SDK transport with isolated temp lease storage, fake capacity/probe and injected identities. Its readable transcript covers grant, queue, poll, release and promotion, cancellation receipt, same-identity retry, double release, identical foreign/unknown errors, and dead-holder reclaim; it exits non-zero on any mismatch. The human judges the transcript against ux.md and its mockups. | F5 | manual | y | Run `node scripts/f5-signoff.ts`; compare its transcript with ux.md and the relevant mockups |

## Risk areas

- **Owner and holder identity:** A worker's authorization comes from the resolved run token and stored active attempt; a controller's owner is scoped to its MCP server session while liveness follows the captured parent process. Never use the short-lived tool handler PID or caller-provided identity. PID reuse requires matching process start tokens as well as boot id.
- **Database compatibility and prefix regression (#218):** v1 rows migrate transactionally to additive minor 2 while `user_version` stays 1; ids and prefix lookup/admission behavior remain intact and main's v1 implementation keeps working. The separate lease DB version must not touch `src/store/migrations.ts`; newer majors must still fail closed. Mixed-version behavior, including accepted reclaim/expiry degradations, is covered in `test/lease/mixed-version.test.ts`.
- **Admission transaction and retry safety:** Reclaim, expiry, promotion, active identity lookup and insertion must be ordered atomically. Same-identity retries must not duplicate reservation or queue entries; distinct identities remain independently admissible. Queue expiry must occur before promotion.
- **Authorization privacy:** Foreign, unknown, and expired receipt ids share the same unavailable error. Do not return owner keys, proofs, or row-existence details. Receipts must be owner scoped and id allocation must avoid reuse during retention.
- **Tool contract and agent behavior:** Both MCP servers must match strict schemas and UX descriptions byte-for-byte. Agents must not run queued work, must release on both command success and failure, and should not retain one lease while waiting for another.
- **Deterministic coverage:** Use a temporary lease DB, fake clock, fake host probe, injected process identity, and fake worker/runtime/mux. Never invoke a real model CLI or real cmux/herdr in automated tests. The manual flow uses two MCP sessions and a throwaway home/checkout only.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S13 | none | Run `node scripts/f5-signoff.ts`. Read the printed transcript and compare each tool call, JSON result, error, and state transition with ux.md and the relevant mockups. Confirm the transcript shows A granted; B queued at position 1 and still queued on poll; A released; B granted on poll and released; cancellation followed by a cancelled receipt; same-identity acquire returning the same id; double release returning the released receipt; foreign and unknown ids producing the identical `lease unavailable to this owner` error; and a dead holder reclaimed on poll. The script must exit zero after all expectations pass; report any missing, unexpected, or mismatched transcript event as a failure. | none | Script-created temporary fixtures |

### Seed data and fixtures

No external seed data. Automated tests create v1/v2 temporary SQLite databases and seed prefix, explicit, queue, receipt, attempt, and process-identity rows through test helpers. The S13 script creates its own temporary lease DB, `MAESTRO_HOME`, checkout, command identities, and fake process records under the OS temp directory, then removes them during cleanup.

### Accounts

No accounts or external login; all scenarios use `Login: none`. The script uses two isolated controller MCP server instances or a controller and worker instance with a fake run/token/attempt; no user account or live run is needed.

### Flags and config

The script sets `MAESTRO_LEASE_CAPACITY=1` in both server configurations, injects `load1=0` with ample free memory, and supplies distinct verified process identities. The fake clock and holder identity are controlled by the script so admission and dead-holder reclaim are deterministic. No user environment changes or additional feature flags are required.

### Services

None. The script links two in-process MCP server instances through the MCP SDK's in-memory or linked transport and uses its temporary SQLite lease store; no network service or port is needed.

### Stubs and reset

The script stubs the host probe, clock, process identity and (for a worker server) run/token/attempt dependencies while exercising the actual MCP registrations and lease DB. It prints each call, JSON result or error in order, checks expected outcomes, and exits non-zero on mismatch. It does not start a model CLI or cmux/herdr. A `finally` cleanup closes both MCP sessions and removes the script's own temporary files, including on failure; verify the temp fixtures are gone after it exits.

### Setup command

None needed. Run `node scripts/f5-signoff.ts` for S13; it creates and cleans its own OS-temp fixtures.

# Plan: Plan-gate wait recording

**Status:** Draft
**Feature:** F5 Plan-gate wait recording (#266)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@d1dba1a
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F5-plan-gate-wait-recording/architecture.md@ead0fd8
**UX:** none — the feature folder has no ux.md. Architecture **User-visible:** no. F5 appends and projects durable records; it adds no screen, so there is no sign-off sheet.
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F5-plan-gate-wait-recording/qa-plan.md@ee64f69

## Global constraints

- Work test first. Task 1 is alone in wave 1 and writes the failing automated tests for every QA scenario S1–S9 before any production or prompt change. Later tasks make those tests pass without weakening assertions or existing F2, F4, F6, or F12 tests. Record which new assertions are already green. Preserve the approved PRD, architecture, and QA plan. Do not edit them.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), and `.ts` suffixes on relative imports. Add no dependencies or native modules. Runtime dependencies remain `yaml`, `zod`, and `@modelcontextprotocol/server`; dev dependencies remain `typescript` and `@types/node`. Only `src/config/` and `src/runner/` read `process.env`, apart from the documented OpenCode plugin exception. Pass `env` and the clock through existing interfaces. Tests may put `GIT_COMMITTER_DATE` on the `env` object they pass in; production code must not read it from `process.env`.
- Store migrations are append-only `{ id, sql }` entries. None is expected. `gate_events.type` is unconstrained `TEXT` (migration `2026-11-16-feature-gate-events`). A `gate_wait` row needs no new table, column, or migration. Do not edit `src/store/migrations.ts`.
- `plugin/skills/` prose is `dev` work. `tech-writer` may edit only `docs/setup.md` (`docs_paths` is `docs/**`). There is no seed script, fixture database, account, credential, service, port, or feature flag beyond the existing `workflow.auto_approve`. The setup command is `npm install`. Tests use temporary Git repositories, controlled committer dates, an injected clock, disposable SQLite stores, and `test/helpers/gate.ts`. Never call a real model CLI or a cmux/herdr session, and never touch `~/.maestro/leases.db`. Reset by deleting each test's temporary repository and store.
- Targeted tests run with `npm run test:file -- <files>`, never bare `node --test`. After a source task, run `npm run typecheck`. The controller dispatches QA for one leased `npm run test:quiet` before the PR. Obtain and release a Maestro CPU lease before a heavy command. `Tier: pool` means omit the tier override. Tasks that share a wave are independent and file-disjoint; a file owned in an earlier wave may be edited again only by a later task that lists it and depends on the earlier owner. Review each diff with `git diff` and the `reviewer` role before commit. Commits use the two trailers required by AGENTS.md.
- Keep F2's `gate_start` identity (`unique_key` `gate-start-${hash}`, `data: { revision_hash }`, `version: 1`) and F12's persisted pre-opt-in `ready_at`. Do not reclassify by walking git history from the wait recorder. Approval's `ApprovalResult` shape stays unchanged. Absence of a `gate_wait` row for the current hash is the only omission signal: never `null`, never `0`. `normalizeGateEvents` and `renderGateAudit` keep ignoring `gate_start` and `gate_wait`, so the stage document's Markdown audit stays byte-for-byte as it is.
- `featureAudit` gains an optional `wait` on gates it already returns. Do not add a gate solely because a `gate_wait` row exists, and do not change `featureAudit`'s parameters. Callers in `src/dispatch/status.ts`, `src/session/wrapup.ts`, `src/pr/create.ts`, and `featureStage` stay source-compatible. F6, F7, and F8 rendering is out of scope.

## Waves

Wave 1 is Task 1 alone. Wave 2 records the wait, projects it, and adds the `gate-ask` command in disjoint files. Wave 3 wires unlisted approval to that recorder and updates the human-ask prompts; those two tasks do not depend on each other. Wave 4 documents the finished command. A task never depends on a peer in its own wave.

### Task 1. Write failing tests for every automated scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/feature/gate.test.ts, test/feature/surface.test.ts, test/feature/approve.test.ts, test/feature/pre-opt-in.test.ts, test/feature/audit.test.ts, test/skills/critic-gate-prompts.test.ts, test/cli/feature-gate.test.ts, test/mcp/feature.test.ts, test/mcp/server.test.ts, test/helpers/gate.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9

Add named `F5 S<n>` tests for all nine scenarios before editing production, prompts, or `docs/setup.md`. Extend `test/helpers/gate.ts` only for shared fixture setup. Load new exports with dynamic `import()` so existing tests in those files still load when `recordGateStart`, `featureGateAsk`, or `recordGateWait` is absent. Drive cohort math through `approve()` with an injected `gateWaitEvents` reader, a fake clock, and a temporary repository whose `GIT_COMMITTER_DATE` is set on the passed `env`. Drive command parity through the CLI and MCP harnesses, and drive the optional store failure through `featureApprove`.

Cover S1 in `test/feature/gate.test.ts` and `test/feature/surface.test.ts`: listed `hld`, `qa-plan`, and `plan` submissions append `gate_start` before `attempt_reserved`; the same hash keeps the first `at` across a store close and reopen; `gate-ask` and the critic path write the same `unique_key` and `data`, and either order is a no-op for the second writer. Cover S2–S5 and S7–S8 in `test/feature/approve.test.ts`: critic-approved wait uses `gate_start.at` and the approval commit's committer time; escalation followed by changes-requested and a later approval stays `escalated` on the original start and the final commit; a `gate-ask` human path with no critic round records `human-path`; pre-opt-in uses the earlier of the ready commit and `gate_start`, including each source earlier and the amended case with no `gate_start`; no ready evidence writes no row; re-approving the same hash does not append a second row and does not read committer time again; a revised hash appends a second row and leaves the first; a thrown committer read or `appendOnce` still returns the original approval result, and a later approve of that same Approved document fills the missing row. Cover the S4 pre-opt-in cases again in `test/feature/pre-opt-in.test.ts` using F12's historical fixture, not a fresh classification walk. Cover S5 and S6 in `test/feature/audit.test.ts`: `gates[].wait` has `cohort`, ISO `ready_at`, `ready_source`, `approval_commit`, ISO `approval_at`, and exact `wait_ms` for critic-approved, escalated, and a reportable human-path gate (human verdict or pre-opt-in verdict already present); a different current hash or a missing row omits `wait` entirely. Do not expect `featureAudit` to invent a gate for an unlisted approval that has only `gate_start` and `gate_wait`. Cover S8's unavailable store in `test/feature/surface.test.ts`: `featureApprove` on an unlisted `hld`, `qa-plan`, or `plan` still returns the approval result when `openStore` throws, and the audit has no `wait`. Cover S9 in `test/feature/surface.test.ts`, `test/cli/feature-gate.test.ts`, `test/mcp/feature.test.ts`, and `test/skills/critic-gate-prompts.test.ts`: `feature gate-ask DOC [--json]` and `feature_gate_ask {path}` accept this feature's `hld`, `qa-plan`, and `plan` documents, return the same `{feature_key, stage, path, revision_hash, recorded}` result, report `recorded: false` on a repeat, and refuse a path that is not that document with `gate_evidence`. Add `feature_gate_ask` to the sorted tool list in `test/mcp/server.test.ts`.

In `test/skills/critic-gate-prompts.test.ts`, assert that `critic-gate.md` calls `gate-ask` immediately before the escalate, human-path, and pre-opt-in asks, including the changes-requested re-ask, and that `f3-hld.md`, `f4-qa-plan.md`, and `f5-plan.md` call it inside the `unlisted_stage` fallback immediately before the pinned question. Update the F4 S11 guard so `feature gate-ask` and `feature_gate_ask` are not treated as a critic `feature gate` / `feature_gate` call: the negative lookahead must also exclude `-ask` and `_ask`. Keep the guard failing a real `feature gate` or `feature_gate` call on that path. Do not edit `test/skills.test.ts` or `test/skills/open-page-approval.test.ts`. Run the files listed above with `npm run test:file -- <files>` and record the red assertions. No `src/`, `plugin/`, or `docs/` edits in this task.

### Task 2. Record gate wait after the approval commit

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/gate-wait.ts, src/feature/approve.ts
**Covers:** S2, S3, S4, S5, S7, S8

Add `src/feature/gate-wait.ts` exporting `recordGateWait` with the architecture's inputs: `root`, `env`, `ref`, `stage`, `path`, `events`, `hash`, `commit`, and an optional committer reader. Default the reader to `git show -s --format=%ct` through the passed `env` (`src/worktree/worktree.ts`'s `git`). Do not walk history and do not call `classifyPreOptIn`. If `events.forGate` already has `unique_key === gate-wait-${hash}`, return immediately without calling the committer reader. Otherwise derive the cohort from `normalizeGateEvents` plus a direct read of `gate_start` rows (`normalizeGateEvents` ignores that type). Match `gate_start` on `data.revision_hash === hash`.

Apply the first matching rule, then write nothing when that rule's `ready_at` is missing:

- `escalated` when `humanVerdict === "approved"` and an escalation exists for the gate, even if a later `human_path` event was appended after changes were requested. `ready_at` is the matching `gate_start.at`. `ready_source` is `gate_start`.
- `critic-approved` when there is no human verdict and the latest round's stored outcome approves this hash. `ready_at` is the matching `gate_start.at`. `ready_source` is `gate_start`.
- `human-path` when `preOptInVerdict.revision_hash === hash`. `ready_at` is `Date.parse(preOptInVerdict.ready_at)`. `ready_source` is `ready_commit` when that instant equals no `gate_start.at` on the gate, and `gate_start` when it does.
- `human-path` when `humanVerdict === "approved"`, there is no escalation, and there is no matching pre-opt-in verdict. `ready_at` is the matching `gate_start.at`. `ready_source` is `gate_start`.
- `human-path` when this hash has a `gate_start`, no escalation, no human verdict, and no approving round. This is the unlisted direct approval. Verified in this worktree: `recordHumanVerdict` throws `verdict_not_eligible` unless escalation, a human path, or a pre-opt-in classification already exists, and unlisted `feature approve` does not require a verdict. `ready_at` is that `gate_start.at`. `ready_source` is `gate_start`.

Anything else returns without a write. When `ready_at` is known, set `wait_ms` to committer milliseconds minus `ready_at` and append one `version: 1` event, `type: "gate_wait"`, `unique_key: gate-wait-${hash}`, `data: { revision_hash, cohort, ready_at, ready_source, approval_commit, approval_at, wait_ms }`. Store both timestamps as ISO strings. `approval_at` comes from `%ct` seconds times 1000, not from the wall clock or the author date. Do not clamp a negative difference.

In `approve()`, add optional `gateWaitEvents` on `ApproveInput`. Every successful return that already has a commit SHA goes through `mirrorResult` exactly once (`finishApproval` always calls it; the refreshed-audit returns call it directly; UX and findings failures return before it). At the top of `mirrorResult`, when `gateStage(type)` and `o.gateWaitEvents` are both set, compute `revisionHash` of the file just written and call `recordGateWait` inside one `try/catch`. On any failure, continue and return the same `ApprovalResult` as today. Do not add a warning field. Do not open a store from `approve()`. Do not edit `surface.ts` in this task. Run the approve, pre-opt-in, and audit tests that call `approve()` directly, then `npm run typecheck`. Leave `featureApprove` and `gate-ask` failures for their owning tasks.

### Task 3. Project wait on the current audit gate

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/audit.ts, src/feature/gate-audit-events.ts
**Covers:** S5, S6

Extend `AuditGate` with optional `wait?: { cohort: "critic-approved" | "escalated" | "human-path"; ready_at: string; ready_source: "gate_start" | "ready_commit"; approval_commit: string; approval_at: string; wait_ms: number }`. In `featureAudit`, keep the current reportable rule (a round or a human verdict). For each gate already emitted, read the raw `gate_wait` rows. The current hash is the latest human verdict's `revision_hash` when a human verdict exists, otherwise the latest round event's `revision_hash`. Copy `data` onto `wait` only when the row is `version: 1`, `data.revision_hash` equals that current hash, and every wait field has the type above. Omit `wait` when the row is absent, the hash differs, or the payload is malformed. Never set `wait: null` or `wait_ms: 0` as a placeholder. Leave `rounds`, `verdict`, `escalation`, `human_verdict`, and the other existing fields unchanged. Update `isAuditGate` so a well-formed `wait` still passes `isFeatureAudit` and a malformed `wait` does not; snapshots that lack `wait` still pass. Do not teach `normalizeGateEvents` or `renderGateAudit` to render `gate_wait`. Do not change the `featureAudit(store, ref)` signature. Run `test/feature/audit.test.ts` and the existing gate-audit render tests, then `npm run typecheck`.

### Task 4. Add the feature gate-ask command

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/gate.ts, src/feature/surface.ts, src/cli/args.ts, src/cli/main.ts, src/mcp/tools.ts
**Covers:** S1, S9

Export one `recordGateStart` from `src/feature/gate.ts` and use it for the existing write in `stepFeatureGate`. Keep that write where it is now: after the author-run check and immediately before the first `attempt_reserved` of a listed critic attempt. Do not write it on the already-approved, pre-opt-in, human-path, or escalation returns. The shared writer submits `version: 1`, `type: "gate_start"`, `unique_key: gate-start-${hash}`, and `data: { revision_hash: hash }` through the existing `append` helper, with one `at` from the caller clock. `recorded` is true only when the stored row's `at` equals that submitted `at`. A different stored `data` payload still throws `store_busy`. An identical payload keeps the original `at`.

Add `featureGateAsk` in `src/feature/surface.ts` beside `featureGate`. Resolve the ref with the same path guard `featureGate` uses, then require the path to be exactly this feature's `architecture.md`, `qa-plan.md`, or `plan.md` (normalize, reject absolute paths and `..`, exact folder match). Factor that shape check so `stepFeatureGate` and `featureGateAsk` share it, without changing `stepFeatureGate`'s current `unlisted_stage` throw for a stage that is absent from `workflow.auto_approve` or is not a plan-gate document. `featureGateAsk` does not read `auto_approve`, does not take a gate claim, and does not dispatch a critic. A path that is not this feature's `hld`, `qa-plan`, or `plan` document throws `GateError("gate_evidence", ...)` with `path`. Return `{feature_key, stage, path, revision_hash, recorded}`. Do not change `featureApprove` in this task.

Register the command on both adapters. In `src/cli/args.ts`, add a pipe-separated `gate-ask DOC [--json]` segment to the `feature` usage line so the skill command scan sees the subcommand `gate-ask`. In `src/cli/main.ts`, accept `feature gate-ask`, allow only `--json`, and exempt that subcommand from the flag guard that currently rejects `--json` for every command other than `approve`, `gate`, and `gate-verdict`. Update the `feature` `UsageError` string to the same segment. Plain text prints the five result fields; `--json` prints the object. Existing `GateError` rendering covers `gate_evidence` and `store_busy`. In `src/mcp/tools.ts`, register `feature_gate_ask` with `{path: string}` and route it through `featureGateAsk`. Run the gate, surface, CLI, and MCP tests named in Task 1, plus `npm run typecheck`.

### Task 5. Open the store for unlisted plan-gate approval

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 4
**Files:** src/feature/surface.ts
**Covers:** S2, S3, S4, S5, S7, S8

Edit only `featureApprove`. Today the `!gated && (!ux || events)` branch returns `approve(...)` without opening the store. Keep that branch for every document that is not `hld`, `qa-plan`, or `plan`, and keep the UX store rules unchanged. For those three stage types, whether or not the stage is listed, pass `gateWaitEvents: store.gateEvents` into `approve()` on the store that is already open. Listed approval must not open the store a second time. When the stage is unlisted, this is a new open: if `openStore` throws, catch it at this call site and call `approve(...)` with no `gateWaitEvents`, exactly as the old short-circuit did. Do not return `store_unavailable` and do not change `ApprovalResult`. A listed stage whose store fails still fails through the existing `requireGateEvidence` path. Do not edit `gate-wait.ts`, `approve.ts`, `gate.ts`, the CLI, or MCP. Run the approve, pre-opt-in, surface, and audit tests, then `npm run typecheck`.

### Task 6. Call gate-ask before each human approval ask

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 4
**Files:** plugin/skills/feature-start/critic-gate.md, plugin/skills/feature-start/stages/f3-hld.md, plugin/skills/feature-start/stages/f4-qa-plan.md, plugin/skills/feature-start/stages/f5-plan.md
**Covers:** S9

`test/skills.test.ts` rejects a `maestro feature` subcommand or an `feature_*` tool name that is not in `src/cli/args.ts` and `src/mcp/tools.ts`, so this task follows Task 4. In `critic-gate.md`, tell the controller to call `maestro feature gate-ask <doc>` or `feature_gate_ask` once, immediately before the `AskUserQuestion`, on `escalate`, `human_path`, and `pre_opt_in_ask`, including the changes-requested re-ask that repeats the human-path question. A repeat is safe when `feature gate` already wrote `gate_start` for that hash. Do not add `gate-ask` to `wait`, `revise`, `resubmit`, or `approved`. Do not add a second `maestro feature check` to the revise entry. Keep every existing action name, `GateError` code, pinned question, and pre-opt-in sentence.

In each stage file's `unlisted_stage` fallback, call `gate-ask` on that stage's document immediately before the pinned question: `architecture.md`, `qa-plan.md`, and `plan.md`. Keep the pinned question and options verbatim. `f5-plan.md` still dispatches the reviewer before the question. Put the new call on the `open_page` line or the next line, with no extra blank line: `test/skills/critic-gate-prompts.test.ts` requires `open_page` within four lines of the question, and `test/skills/open-page-approval.test.ts` still requires the URL to be printed before the question. Each stage file must keep the six headings `Enter when`, `Dispatch`, `Check`, `Gate`, `On changes`, and `Exit`, in that order, and stay under 60 lines. Do not edit other stage files or other skills. A later `gate-ask` uses the context clock; F12's classifier keeps the earliest `gate_start` or ready commit, so a call made after opt-in does not replace an earlier ready instant. Run `npm run test:file -- test/skills/critic-gate-prompts.test.ts test/skills.test.ts test/skills/open-page-approval.test.ts`.

### Task 7. Document gate-ask and the wait record

**Role:** tech-writer
**Tier:** pool
**Wave:** 4
**Depends on:** Task 4, Task 5, Task 6
**Files:** docs/setup.md
**Covers:** S9

Update the feature command block and the Critic-approved plan gates section, and only those parts of `docs/setup.md`. Document `maestro feature gate-ask DOC [--json]` and MCP `feature_gate_ask {path}`: it records `gate_start` for the current hash of this feature's `hld`, `qa-plan`, or `plan` document, does not consult `workflow.auto_approve`, does not dispatch a critic, and returns `recorded: false` when the event already exists. A path outside that document is `gate_evidence`. Say that the feature-start prompts call it immediately before a human approval ask. Say that `feature approve` of an unlisted plan-gate document tries to open the shared store and still approves if that open fails. Describe the stored wait as cohort, ready time, ready source, approval commit, and `wait_ms`, read back on `featureAudit` as optional `gates[].wait` for the current hash only. Say that a gate with no ready evidence has no `wait` property, and that this slice does not render `wait` into the stage document or into the F6, F7, or F8 views. No tests or source edits. Check the wording against `src/cli/args.ts`, `src/mcp/tools.ts`, and `plugin/skills/feature-start/critic-gate.md`.

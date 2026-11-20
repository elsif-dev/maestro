# Plan: Plan-gate wait recording

**Status:** Approved
**Feature:** F5 Plan-gate wait recording (#266)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@d1dba1a
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F5-plan-gate-wait-recording/architecture.md@985528c
**UX:** none — the feature folder has no ux.md. Architecture **User-visible:** no. F5 appends and projects durable records; it adds no screen, so there is no sign-off sheet.
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F5-plan-gate-wait-recording/qa-plan.md@0be75ec

## Global constraints

- Work test first. Task 1 is alone in wave 1 and writes the failing automated tests for every QA scenario S1–S13 before any production or prompt change. Later tasks make those tests pass and together cover every scenario. Record which new assertions are already green. Preserve the approved PRD, architecture, and QA plan. Do not edit them.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), and `.ts` suffixes on relative imports. Add no dependencies or native modules. Runtime dependencies remain `yaml`, `zod`, and `@modelcontextprotocol/server`; dev dependencies remain `typescript` and `@types/node`. Only `src/config/` and `src/runner/` read `process.env`, apart from the documented OpenCode plugin exception. Pass `env` and the clock through existing interfaces. Tests may put `GIT_COMMITTER_DATE` on the `env` object they pass in; production code must not read it from `process.env`.
- Store migrations are append-only `{ id, sql }` entries. None is expected. `gate_events.type` is unconstrained `TEXT` (migration `2026-11-16-feature-gate-events`). A `gate_wait` row needs no new table, column, or migration. Do not edit `src/store/migrations.ts`.
- `plugin/skills/` prose is `dev` work. `tech-writer` may edit only `docs/setup.md` (`docs_paths` is `docs/**`). There is no seed script, fixture database, account, credential, service, port, or feature flag beyond the existing `workflow.auto_approve`. The setup command is `npm install`. Tests use temporary Git repositories, controlled committer dates, an injected clock, disposable SQLite stores, and `test/helpers/gate.ts`. Never call a real model CLI or a cmux/herdr session, and never touch `~/.maestro/leases.db`. Reset by deleting each test's temporary repository and store.
- Targeted tests run with `npm run test:file -- <files>`, never bare `node --test`. After a source task, run `npm run typecheck`. The controller dispatches QA for one leased `npm run test:quiet` before the PR. Obtain and release a Maestro CPU lease before a heavy command. `Tier: pool` means omit the tier override. Tasks that share a wave are independent and file-disjoint; a file owned in an earlier wave may be edited again only by a later task that lists it and depends on the earlier owner. Review each diff with `git diff` and the `reviewer` role before commit. Commits use the two trailers required by AGENTS.md.
- Keep F2's `gate_start` identity (`unique_key` `gate-start-${hash}`, `data: { revision_hash }`, `version: 1`) and F12's persisted pre-opt-in `ready_at`. Do not reclassify by walking git history from the wait recorder. Approval's `ApprovalResult` shape stays unchanged. Absence of a `gate_wait` row for the approved hash is the only omission signal: never `null`, never `0`. `normalizeGateEvents` and `renderGateAudit` keep ignoring `gate_start` and `gate_wait`, so the stage document's Markdown audit stays as it is.
- Cohort comes from the raw `GateEvent[]` for the approved hash, using the architecture's five-rule first-match precedence and episode boundary. When more than one rule's condition is true, the earlier rule wins; do not combine rules. For every cohort other than pre-opt-in, `ready_at` is that hash's own `gate_start.at`. Pre-opt-in uses the ready instant already stored on the approving human verdict.
- Read-back is a top-level `featureAudit().waits[]`: the latest `gate_wait` row per gate. There is no `gates[].wait` and no `AuditGate.wait`. `gates[]` fields and the reportable rule stay unchanged. `featureAudit(store, ref)` keeps its signature. Callers in `src/dispatch/status.ts`, `src/session/wrapup.ts`, `src/pr/create.ts`, and `featureStage` stay source-compatible because they already attach or spread the whole audit, and F6/F7/F8 Markdown walks `audit.gates` only. Omit the `waits` key when there are no wait rows, so existing fixtures stay byte-for-byte. The one new return is an audit object with `gates: []` and `waits` when an unlisted gate has a wait and no reportable gate; today that call returns `undefined`. Rendering `waits` into stage docs or F6/F7/F8 views is out of scope.
- Call `recordGateWait` once inside `mirrorResult`, after the approval commit exists, with `mirrorResult`'s parameter type widened so that call can see the event writer. Wrap that one call in `try/catch`. A failure there leaves `ApprovalResult` unchanged. The optional store open, and the catch that continues approval when that open throws, stay in `featureApprove` (`src/feature/surface.ts`), the caller of `approve()`. They do not move into `featureAudit` or into `featureAudit`'s callers (`featureStage`, `status`, wrap-up, PR create).

## Waves

Wave 1 is Task 1 alone. Wave 2 records the wait from raw hash-matched events, projects `waits[]`, and adds the `gate-ask` command in disjoint files. Wave 3 wires unlisted approval to that recorder and updates the human-ask prompts; those two tasks do not depend on each other. Wave 4 documents the finished command. A task never depends on a peer in its own wave.

### Task 1. Write failing tests for every automated scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/feature/gate.test.ts, test/feature/surface.test.ts, test/feature/approve.test.ts, test/feature/pre-opt-in.test.ts, test/feature/audit.test.ts, test/feature/stage.test.ts, test/feature/status.test.ts, test/skills/critic-gate-prompts.test.ts, test/cli/feature-gate.test.ts, test/mcp/feature.test.ts, test/mcp/server.test.ts, test/helpers/gate.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13

Add named `F5 S<n>` tests for all thirteen scenarios before editing production, prompts, or `docs/setup.md`. Extend `test/helpers/gate.ts` only for shared fixture setup. Load `recordGateStart`, `featureGateAsk`, and `recordGateWait` with dynamic `import()` so existing tests in those files still load while the exports are absent. `test/feature/status.test.ts` does not exist; create it. `test/feature/stage.test.ts` already imports `featureStage`. Leave `test/dispatch/status.test.ts`, `test/skills.test.ts`, and `test/skills/open-page-approval.test.ts` unedited.

Drive cohort math through `approve()` with an injected `gateWaitEvents` writer (`forGate` and `appendOnce`), a fake clock, and a temporary repository whose `GIT_COMMITTER_DATE` is set on the passed `env`. The field is absent from `ApproveInput` until Task 2; the test runner strips types, so the extra field is present at runtime for Task 2 to read. Drive the unlisted `featureApprove` path, including store-open failure, through `test/feature/surface.test.ts`. Drive command parity through the CLI and MCP harnesses. Those surface, CLI, and MCP assertions stay red until Tasks 4 and 5. Critic-path `gate_start` assertions may already be green, because `stepFeatureGate` writes that event today; record them and keep them.

Cover S1 in `test/feature/gate.test.ts` and `test/feature/surface.test.ts`: listed `hld`, `qa-plan`, and `plan` submissions append `gate_start` before `attempt_reserved`; the same hash keeps the first `at` across a store close and reopen; `gate-ask` and the critic path write the same `unique_key` and `data`, and either order is a no-op for the second writer.

Cover S2–S5 and S7–S12 in `test/feature/approve.test.ts`. Build each cohort from raw events whose `data.revision_hash` is the approved hash. Assert the architecture's first-match order, including cases where more than one condition is true: an approving round plus an approving human verdict is not `critic-approved`; an escalation inside the open episode plus a pre-opt-in verdict is `escalated`, not pre-opt-in. S3 and S9: after changes were requested and the document revised, `ready_at` is the approved hash's own `gate_start.at`, and the wait ends at that approval commit's committer time. S4, also in `test/feature/pre-opt-in.test.ts` on F12's historical fixture: `ready_at` is the persisted verdict instant (the earlier of the ready-form commit and this hash's `gate_start`, or the ready-form commit when this hash has no start), and `ready_source` names the winner. S5: no matching rule writes no row. S7: re-approving the same hash does not append a second row and does not read committer time again; a later hash appends a second row and leaves the first. S8: escalate and human-approve hash A, then revise to B and cleanly critic-approve B; B is `critic-approved` from B's `gate_start`, and A's escalation and human verdict do not leak. On that same episode family, add one assertion and do not mint an S14: after the approving boundary, the single `escalation` row (`unique_key` `"escalation"`) stays before the boundary, so a later hash is not `escalated`. S9: escalate at A, request changes, revise to B, and human-approve B with no approving critic round for B; B stays `escalated` from B's own `gate_start`. A `changes-requested` outcome does not close the episode. S10: approve A after escalation but force A's `gate_wait` append to fail, then revise to B and cleanly approve B; A's approving round still closes the episode, so B is `critic-approved` from B's `gate_start` even though A has no wait row. S11: with only a same-hash `gate_start`, no human verdict, and no rounds for that hash, record `human-path` from that start. A non-approving round for the hash, a `gate_start`, and no human verdict match no rule and write nothing. S12: a thrown committer read or `appendOnce` still returns the original approval result, and a later approve of that same Approved document fills the missing row. A second `appendOnce` whose payload differs for the same `gate-wait-${hash}` also leaves the approval result unchanged and keeps the first stored row.

Cover S5–S7 in `test/feature/audit.test.ts`, `test/feature/stage.test.ts`, and `test/feature/status.test.ts`. `featureAudit().waits[]` has one entry per gate from that gate's latest `gate_wait`, with `stage`, `path`, `revision_hash`, `cohort`, ISO `ready_at`, `ready_source`, `approval_commit`, ISO `approval_at`, and exact `wait_ms`. Older rows stay in the store and are absent from `waits`. An unlisted human-path gate appears in `waits` and is absent from `gates[]`. When that is the only evidence, `featureAudit` returns `{ feature_key, gates: [], waits }` rather than `undefined`. When no wait rows exist, the returned audit has no `waits` key, and a feature with no reportable gates and no waits is still `undefined`. Never project `null` or `wait_ms: 0` as a placeholder. `gates[]` fields and the reportable rule stay as they are. `featureStage` spreads that audit onto the stage report. `status` from `src/dispatch/status.ts` attaches the same object; do not edit `src/dispatch/status.ts`. Hand-built audits passed to `renderPlanGateAudits` and `applyAgentGatesSection` keep today's Markdown when `waits` is present, because those functions iterate `gates` only; record that assertion if it is already green. `isFeatureAudit` accepts a snapshot with no `waits` and a snapshot with a well-formed `waits` array, and rejects a malformed `waits` value. A `wait` property on a gate is not part of the contract.

Cover S11 and S12 again in `test/feature/surface.test.ts`: `gate-ask` then `featureApprove` on an unlisted `hld`, `qa-plan`, or `plan`, with no `feature gate-verdict`, records `human-path` from that hash's start; when `openStore` throws, the same approval still returns and the audit has no `waits` entry.

Cover S13 in `test/feature/surface.test.ts`, `test/cli/feature-gate.test.ts`, `test/mcp/feature.test.ts`, and `test/skills/critic-gate-prompts.test.ts`. `feature gate-ask DOC [--json]` and `feature_gate_ask {path}` accept this feature's `hld`, `qa-plan`, and `plan` documents, return the same `{feature_key, stage, path, revision_hash, recorded}` result, report `recorded: false` on a repeat, and refuse a path that is not that document with `gate_evidence`. Add `feature_gate_ask` to the sorted tool list in `test/mcp/server.test.ts`, between `feature_gate` and `feature_gate_verdict`.

In `test/skills/critic-gate-prompts.test.ts`, assert that `critic-gate.md` calls `gate-ask` immediately before the escalate, human-path, and pre-opt-in asks, including the changes-requested re-ask, and that `f3-hld.md`, `f4-qa-plan.md`, and `f5-plan.md` call it inside the `unlisted_stage` fallback immediately before the pinned question. Update the F4 S11 guard at the `feature gate|feature_gate` lookahead so `feature gate-ask` and `feature_gate_ask` are not treated as a critic `feature gate` / `feature_gate` call: the negative lookahead must also exclude `-ask` and `_ask`. Keep the guard failing a real `feature gate` or `feature_gate` call on that path. Run the files listed above with `npm run test:file -- <files>` and record the red assertions. No `src/`, `plugin/`, or `docs/` edits in this task.

### Task 2. Record gate wait from raw hash-matched events

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/gate-wait.ts, src/feature/approve.ts
**Covers:** S2, S3, S4, S5, S7, S8, S9, S10, S11, S12

Add `src/feature/gate-wait.ts` exporting `recordGateWait` with `root`, `env`, `ref`, `stage`, `path`, `events` (`GateEvents`, so it can `forGate` and `appendOnce`), `hash`, `commit`, and optional `now`. Read committer time with one `git show -s --format=%ct <commit>` through `src/worktree/worktree.ts`'s `git(root, env, ...)`. Do not read `process.env`, do not walk history, and do not call `classifyPreOptIn`. If `forGate` already contains `unique_key === gate-wait-${hash}`, return before that git call.

Read the seq-ordered raw events. Do not call `normalizeGateEvents`. Over that array:

- `roundsForHash` is the `round` events with `data.revision_hash === hash`.
- `humanVerdictForHash` is the last `human_verdict` with `data.revision_hash === hash` and an approving verdict (`approve` or `approved`).
- `gateStartForHash` is the `gate_start` with `data.revision_hash === hash`.
- The episode boundary is the position of the latest among: any `gate_wait`; any `round` with `data.outcome === "approve"` and `data.revision_hash !== hash`; any approving `human_verdict` with `data.revision_hash !== hash`. When none of those exist, the boundary is before the first event. A `changes-requested` outcome does not close the episode. An approving round or verdict for a different hash closes that episode even when that hash has no `gate_wait` row.
- `escalationInEpisode` is true when an `escalation` event sits strictly after that boundary. The writer uses the fixed `unique_key` `"escalation"`, so at most one such row exists on the gate.

Apply the first matching rule. If several conditions are true, do not combine them:

1. `critic-approved` when `roundsForHash` contains `data.outcome === "approve"` and `humanVerdictForHash` is absent. `ready_at` is `gateStartForHash.at`. `ready_source` is `gate_start`.
2. `escalated` when `humanVerdictForHash` is present and `escalationInEpisode` is true. `ready_at` is `gateStartForHash.at`. `ready_source` is `gate_start`. This precedes the pre-opt-in and plain human-path rules, so an escalation that is still inside the open episode stays `escalated` after changes were requested and the document was revised.
3. `human-path` when `humanVerdictForHash.data.source === "pre-opt-in ask"` and `data.path_reason === "pre-opt-in ask"`. `ready_at` is `Date.parse` of that verdict's `data.ready_at`. `ready_source` is `ready_commit` when that instant is not equal to `gateStartForHash?.at` (including when this hash has no start); otherwise `gate_start`.
4. `human-path` for any other approving human verdict for this hash. `ready_at` is `gateStartForHash.at`. `ready_source` is `gate_start`.
5. `human-path` when `humanVerdictForHash` is absent, `roundsForHash` is empty, and `gateStartForHash` exists. This is the unlisted direct approval: `recordHumanVerdict` throws `verdict_not_eligible` unless escalation, a human path, or a pre-opt-in classification already exists, and unlisted `feature approve` does not require a verdict. `ready_at` is that start. `ready_source` is `gate_start`.

When no rule matches, or the matched `ready_at` is undefined, return without a write. A non-approving round plus a `gate_start` and no human verdict matches nothing. When `ready_at` is known, set `wait_ms` to committer milliseconds minus `ready_at` and append one `version: 1` event, `type: "gate_wait"`, `unique_key: gate-wait-${hash}`, `data: { revision_hash, cohort, ready_at, ready_source, approval_commit, approval_at, wait_ms }`. Store both timestamps as ISO strings. `approval_at` is `%ct` seconds times 1000. Do not clamp a negative difference. Pass `now` through to the event `at` when the caller supplied a clock.

Verified in this worktree: `ApproveInput` has `gateEvents?: GateEventsReader` and `now?`, and it has no `gateWaitEvents`. `mirrorResult` is declared as `{root, path, ref, env, mirror?}` even though every caller passes the full `ApproveInput`. `GateEvents` is `GateEventsReader` plus `appendOnce`. Add optional `gateWaitEvents?: GateEvents` on `ApproveInput`. Widen `ApproveInput.gateEvents` from `GateEventsReader` to `GateEvents` so the preferred writer can append; `store.gateEvents` already has `appendOnce`, and `requireGateEvidence` still accepts it. Widen `mirrorResult`'s parameter with `gateEvents?: GateEvents`, `gateWaitEvents?: GateEvents`, and `now?: () => number`. At the top of `mirrorResult`, when `gateStage(type)` is defined and `o.gateEvents` or `o.gateWaitEvents` is present, recompute `revisionHash` of the file just written and call `recordGateWait` once with `events: o.gateEvents ?? o.gateWaitEvents`, the commit, and `now: o.now`, inside one `try/catch`. On any failure, continue and return the same `ApprovalResult` as today. Do not add a warning field. Do not open a store from `approve()`. Do not edit `surface.ts` in this task. Listed approval already passes `gateEvents`, so the listed cohort tests go green here. Run the approve, pre-opt-in, and audit tests that call `approve()` directly, then `npm run typecheck`. Leave `featureApprove`'s new store open and `gate-ask` for their owning tasks.

### Task 3. Project the latest wait per gate

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/audit.ts, src/feature/gate-audit-events.ts
**Covers:** S5, S6, S7

Add `AuditWait` and optional `waits?: AuditWait[]` on `FeatureAudit`. `AuditWait` is `{ stage: "hld" | "qa-plan" | "plan"; path: string; revision_hash: string; cohort: "critic-approved" | "escalated" | "human-path"; ready_at: string; ready_source: "gate_start" | "ready_commit"; approval_commit: string; approval_at: string; wait_ms: number }`. Do not add `wait` to `AuditGate`. Leave `isAuditGate` unchanged.

In `featureAudit`, keep the current `gates[]` loop and reportable rule. Separately, for each of the three `GATE_DOCS` identities, take the last `version: 1` `gate_wait` whose `data` has every `AuditWait` field at the right type. Skip a malformed row. Map the surviving row onto one `AuditWait`. Omit that gate when it has no usable row. Omit the `waits` key when the array would be empty. When `gates` is empty and `waits` is non-empty, return `{ feature_key, gates: [], waits }` instead of `undefined`. When both are empty, still return `undefined`. Do not change `featureAudit(store, ref)`.

Update `isFeatureAudit` so a missing `waits` still passes, a well-formed array passes, and a malformed `waits` value fails. Do not teach `normalizeGateEvents` or `renderGateAudit` to render `gate_wait`. Do not edit `surface.ts`, `src/dispatch/status.ts`, `src/session/`, `src/pr/`, or `src/store/sqlite.ts`. Run `test/feature/audit.test.ts`, `test/feature/stage.test.ts`, `test/feature/status.test.ts`, and the existing gate-audit render tests, then `npm run typecheck`.

### Task 4. Add the feature gate-ask command

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/gate.ts, src/feature/surface.ts, src/cli/args.ts, src/cli/main.ts, src/mcp/tools.ts
**Covers:** S1, S13

Export one `recordGateStart` from `src/feature/gate.ts` and use it for the existing write in `stepFeatureGate`. Keep that write where it is now: after the author-run check and immediately before the first `attempt_reserved` of a listed critic attempt. Do not write it on the already-approved, pre-opt-in, human-path, or escalation returns. The shared writer submits `version: 1`, `type: "gate_start"`, `unique_key: gate-start-${hash}`, and `data: { revision_hash: hash }` through the existing `append` helper, with one `at` from the caller clock. `recorded` is true only when the stored row's `at` equals that submitted `at`. A different stored `data` payload still throws `store_busy`. An identical payload keeps the original `at`.

Add `featureGateAsk` in `src/feature/surface.ts` beside `featureGate`. Resolve the ref with the same path guard `featureGate` uses, then require the path to be exactly this feature's `architecture.md`, `qa-plan.md`, or `plan.md` (normalize, reject absolute paths and `..`, exact folder match). Factor that shape check so `stepFeatureGate` and `featureGateAsk` share it, without changing `stepFeatureGate`'s current `unlisted_stage` throw for a stage that is absent from `workflow.auto_approve` or is not a plan-gate document. `featureGateAsk` does not read `auto_approve`, does not take a gate claim, and does not dispatch a critic. A path that is not this feature's `hld`, `qa-plan`, or `plan` document throws `GateError("gate_evidence", ...)` with `path`. Return `{feature_key, stage, path, revision_hash, recorded}`. Do not change `featureApprove` in this task.

Register the command on both adapters. In `src/cli/args.ts`, add a pipe-separated `gate-ask DOC [--json]` segment to the `feature` usage line so the skill command scan sees the subcommand `gate-ask`. In `src/cli/main.ts`, accept `feature gate-ask`, allow only `--json`, and exempt that subcommand from the flag guard that currently rejects `--json` for every command other than `approve`, `gate`, and `gate-verdict`. Update the `feature` `UsageError` string to the same segment. Plain text prints the five result fields; `--json` prints the object. Existing `GateError` rendering covers `gate_evidence` and `store_busy`. In `src/mcp/tools.ts`, register `feature_gate_ask` with `{path: string}` and route it through `featureGateAsk`, in alphabetical order between `feature_gate` and `feature_gate_verdict`. Run the gate, surface, CLI, and MCP tests named in Task 1, plus `npm run typecheck`.

### Task 5. Open the store for unlisted plan-gate approval

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 4
**Files:** src/feature/surface.ts
**Covers:** S11, S12

Edit only `featureApprove`. Today the `!gated && (!ux || events)` branch returns `approve(...)` without opening the store. Keep that branch for every document that is not `hld`, `qa-plan`, or `plan`, and keep the UX store rules unchanged. For those three stage types, open the main-checkout store once and pass `gateWaitEvents: store.gateEvents` into `approve()`. On the listed path the store is already open for `gateEvents`; do not open it a second time. `mirrorResult` prefers `o.gateEvents`, so a listed approval still records through that writer. When the stage is unlisted, this open is new: if `openStore` throws, catch it at this call site and call `approve(...)` with no `gateWaitEvents`. Do not return `store_unavailable` and do not change `ApprovalResult`. A listed stage whose store fails still fails through the existing path. This catch stays here, in the caller of `approve()`. Do not add it to `featureAudit`, `featureStage`, `status`, wrap-up, or PR create. Do not edit `gate-wait.ts`, `approve.ts`, `gate.ts`, the CLI, or MCP. Run the approve, pre-opt-in, surface, and audit tests, then `npm run typecheck`.

### Task 6. Call gate-ask before each human approval ask

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 4
**Files:** plugin/skills/feature-start/critic-gate.md, plugin/skills/feature-start/stages/f3-hld.md, plugin/skills/feature-start/stages/f4-qa-plan.md, plugin/skills/feature-start/stages/f5-plan.md
**Covers:** S13

`test/skills.test.ts` rejects a `maestro feature` subcommand or an `feature_*` tool name that is not in `src/cli/args.ts` and `src/mcp/tools.ts`, so this task follows Task 4. In `critic-gate.md`, tell the controller to call `maestro feature gate-ask <doc>` or `feature_gate_ask` once, immediately before the `AskUserQuestion`, on `escalate`, `human_path`, and `pre_opt_in_ask`, including the changes-requested re-ask that repeats the human-path question. A repeat is safe when `feature gate` already wrote `gate_start` for that hash. Do not add `gate-ask` to `wait`, `revise`, `resubmit`, or `approved`. Do not add a second `maestro feature check` to the revise entry. Keep every existing action name, `GateError` code, pinned question, and pre-opt-in sentence.

In each stage file's `unlisted_stage` fallback, call `gate-ask` on that stage's document immediately before the pinned question: `architecture.md`, `qa-plan.md`, and `plan.md`. Keep the pinned question and options verbatim. `f5-plan.md` still dispatches the reviewer before the question. Put the new call on the `open_page` line or the next line, with no extra blank line: `test/skills/critic-gate-prompts.test.ts` requires `open_page` within four lines of the question, and `test/skills/open-page-approval.test.ts` still requires the URL to be printed before the question. Each stage file must keep the six headings `Enter when`, `Dispatch`, `Check`, `Gate`, `On changes`, and `Exit`, in that order, and stay under 60 lines. Do not edit other stage files or other skills. A later `gate-ask` uses the context clock; F12's classifier keeps the earliest `gate_start` or ready commit, so a call made after opt-in does not replace an earlier ready instant. Run `npm run test:file -- test/skills/critic-gate-prompts.test.ts test/skills.test.ts test/skills/open-page-approval.test.ts`.

### Task 7. Document gate-ask and the wait record

**Role:** tech-writer
**Tier:** pool
**Wave:** 4
**Depends on:** Task 4, Task 5, Task 6
**Files:** docs/setup.md
**Covers:** S13

Update the feature command block and the Critic-approved plan gates section, and only those parts of `docs/setup.md`. Document `maestro feature gate-ask DOC [--json]` and MCP `feature_gate_ask {path}`: it records `gate_start` for the current hash of this feature's `hld`, `qa-plan`, or `plan` document, does not consult `workflow.auto_approve`, does not dispatch a critic, and returns `recorded: false` when the event already exists. A path outside that document is `gate_evidence`. Say that the feature-start prompts call it immediately before a human approval ask. Say that `feature approve` of an unlisted plan-gate document tries to open the shared store and still approves if that open fails. Describe the stored wait as cohort, ready time, ready source, approval commit, and `wait_ms`, read back as top-level `featureAudit().waits[]` (one latest `gate_wait` per gate, including an unlisted gate that is absent from `gates[]`). Say that a feature with no wait rows has no `waits` key, and that this slice does not render `waits` into the stage document or into the F6, F7, or F8 views. No tests or source edits. Check the wording against `src/cli/args.ts`, `src/mcp/tools.ts`, and `plugin/skills/feature-start/critic-gate.md`.

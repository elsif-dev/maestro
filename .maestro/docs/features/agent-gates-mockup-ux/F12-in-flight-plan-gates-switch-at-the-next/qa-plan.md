# QA Plan: In-flight plan gates switch at the next gate
**Status:** Approved
**Feature:** F12 In-flight plan gates switch at the next gate (#273)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@9f18d2e328527ea17c1751cefbc33a4ebceade67

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Historical classification uses the first committed opt-in timestamp, or the persisted first config-load timestamp when opt-in is uncommitted. A passing non-Approved stage-doc commit strictly before that instant and a `gate_start` strictly before it each classify as `pre_opt_in_ask`; commits/events after or equal to opt-in, no evidence, and a ready commit whose historical `feature check` fails classify as normal. Use controlled committer dates and an injected clock. | AC1 | automated | n | `test/feature/pre-opt-in.test.ts` — committed and uncommitted opt-in, ready-form/equal-boundary/gate-start classification |
| S2 | First uncommitted opt-in observation is persisted once and survives restart: repeated config loads and gate calls retain its original millisecond time; a store write/read failure returns `pre_opt_in_classification` before dispatch or verdict mutation. | AC1 | automated | n | `test/feature/pre-opt-in.test.ts` — opt-in load persistence, restart, idempotency, and fail-closed store errors |
| S3 | Historical readiness is checked at the candidate document commit using its same-commit sibling `qa-plan.md`; a plan invalid at that snapshot but valid in the current tree is not backdated as ready. Gate-start-only evidence independently opens a pre-opt-in ask, preserves its earliest event time, and is not replaced by a later submission. | AC1 | automated | n | `test/feature/pre-opt-in.test.ts` — historical sibling snapshot and gate_start-only/earliest-event evidence |
| S4 | For an open-before-opt-in gate, `feature gate` returns stable `pre_opt_in_ask` fields (`entry_reason`, ISO UTC `ready_at`/`opted_in_at`, current revision hash), consumes zero critic rounds, and dispatches no reviewer. Repeated calls remain stable for the same revision. | F12 | automated | n | `test/feature/gate.test.ts` — pre_opt_in_ask result stability, timestamp serialization, and no critic dispatch |
| S5 | A human approval on the classified path is stored against the current F2 revision hash with `source` and `path_reason` `pre-opt-in ask`, while the person's rationale is preserved separately. `feature approve` accepts the matching verdict; an edit outside audit/Status changes the hash and requires a new human decision. | AC2 | automated | n | `test/feature/gate.test.ts`; `test/feature/approve.test.ts` — pre-opt-in human verdict persistence, matching approval, and stale revision rejection |
| S6 | A forged `source: pre-opt-in ask` human verdict on a normally opened critic gate is rejected (`verdict_not_eligible`); approval evidence also rejects the forged source without independent current classification (`gate_evidence`). | AC3 | automated | n | `test/feature/gate.test.ts`; `test/feature/approve.test.ts` — forged pre-opt-in source rejected at verdict and approval boundaries |
| S7 | If classification cannot read required git history, same-commit snapshot, config observation, or gate store, the operation fails closed with `pre_opt_in_classification`, performs no reviewer dispatch, and records neither a human verdict nor an approval. | AC3 | automated | n | `test/feature/pre-opt-in.test.ts`; `test/feature/gate.test.ts` — classification failures prevent dispatch and mutation |
| S8 | After the person requests changes on a pre-opt-in ask, the author revision receives a new hash and the old verdict cannot approve it. The gate returns the same human path for the revised hash, dispatches no critic, and accepts only a new matching decision. | F12 | automated | n | `test/feature/gate.test.ts`; `test/feature/approve.test.ts` — request-changes loop remains human-owned across revisions |
| S9 | After resolving a pre-opt-in ask, the next independently listed gate with no earlier ready/start evidence uses the normal F2/F4 critic flow and dispatches the reviewer. | AC4 | automated | n | `test/feature/gate.test.ts` — next stage is classified independently and starts critic review |
| S10 | An already-Approved unchanged stage remains approved when opt-in changes: gate handling creates no new verdict, audit rewrite, or approval commit. A newly submitted normal listed gate records revision-bound `gate_start` before its first critic reservation, and a repeated same-hash submission preserves the first timestamp. | F12 | automated | n | `test/feature/gate.test.ts`; `test/feature/approve.test.ts` — existing approval preservation and gate_start ordering/idempotency |
| S11 | The readable audit for a pre-opt-in decision shows human verdict, source, path reason, the person's rationale, matching revision hash, Ready at, Opted in at, and `Critic rounds: none`; changing audit/Status alone does not invalidate the hash. | F12 | automated | n | `test/feature/audit.test.ts`; `test/feature/gate.test.ts` — pre-opt-in audit projection and revision-hash exclusion |
| S12 | `critic-gate.md` has a `pre_opt_in_ask` path that opens the stage document, explains the ask predates opt-in, asks approve/request changes, records the person's rationale and approval only after a matching verdict, and on revision says the critic was not dispatched. The path never dispatches a critic. | F12 | automated | n | `test/skills/critic-gate-prompts.test.ts` — pre_opt_in_ask wording, decision sequence, and no critic dispatch instruction |
| S13 | Inspect the controller's pre-opt-in ask as rendered in the pane: it states the existing ask stays with the person, presents the stage-specific approve/request-changes choices, and the displayed gate result states no critic was started. Judge the wording and sequence against the approved mockups. | F12 | manual | y | Controller ask and CLI output; mockups `pre-opt-in-gate.txt`, `pre-opt-in-approval.txt`, `request-changes-loop.txt` |

## Risk areas

- **Historical evidence must be trustworthy.** Only a committed document that passed checks at its own Git snapshot is ready evidence; tests must include the same-commit sibling QA plan to catch live-tree lookups.
- **Timestamp boundary and persistence.** Strictly earlier is required; equality is normal-path. First uncommitted opt-in time must survive process restart and retries without moving.
- **Human-path authorization.** A source string is not proof. Verdict recording and approval must independently classify current config/history and match the current revision hash.
- **No critic on the old ask.** Classification must happen before reservation/dispatch, including failures and repeated calls; after request changes the path remains human-owned.
- **Next-gate independence and F5 compatibility.** Each stage is classified separately. `gate_start` is durable before a new critic attempt and first-time/idempotency semantics remain stable.
- **Audit stability.** Audit and Status changes stay outside the F2 revision hash, while all other document edits invalidate an old verdict.
- **Manual controller wording.** Automated tests can pin prompt instructions, but cannot establish that a live controller opens the stage page and presents the exact user-facing choice.

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S13 | `${MAESTRO_ORIGIN}/mockups/agent-gates-mockup-ux/F12-in-flight-plan-gates-switch-at-the-next/` | Open the feature mockup page. In the controller pane, run the `pre_opt_in_ask` flow for an open plan; verify the existing-ask explanation, approve/request-changes choices, no critic dispatch, and revised-hash wording after requesting changes. Compare displayed output with the approved frames. | none | `F12 pre-opt-in gate` and `request-changes-loop` mockup fixtures |

### Seed data and fixtures

No external seed records. Automated tests create disposable Git repositories with controlled commit dates, same-commit plan/QA-plan snapshots, isolated SQLite stores, injected clocks, and stubbed reviewer dispatch. The manual scenario uses the checked-in F12 mockup frames and a prepared pre-opt-in gate fixture; do not use a real model CLI.

### Accounts

None; Login is `none`.

### Flags and config

Use a project config listing the tested stage in `workflow.auto_approve`. The manual fixture must represent a ready non-Approved plan before opt-in, then preserve its opt-in timestamp and revision hash across a restart.

### Services

No browser service or port assignment was available: `node src/cli/bin.ts ports` failed because the sandbox could not write `.env.worktree` (`EROFS`). The URL uses `${MAESTRO_ORIGIN}` from `.env.worktree` when available; the sign-off run must use the worktree's assigned Maestro origin.

### Stubs and reset

Stub reviewer dispatch and never invoke a model CLI or cmux/herdr session. Automated tests own all repositories, databases, events, and documents in temporary directories and remove them on completion. Reset the manual fixture to its prepared pre-opt-in state before repeating S13.

### Setup command

`npm install`

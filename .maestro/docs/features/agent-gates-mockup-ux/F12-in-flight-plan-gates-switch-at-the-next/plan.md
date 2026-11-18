# Plan: In-flight plan gates switch at the next gate

**Status:** Approved
**Feature:** F12 In-flight plan gates switch at the next gate (#273)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@9f18d2e328527ea17c1751cefbc33a4ebceade67
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F12-in-flight-plan-gates-switch-at-the-next/architecture.md@22981f7786c450f36d6bbb12fe5c676aea9b6b6c
**UX:** .maestro/docs/features/agent-gates-mockup-ux/F12-in-flight-plan-gates-switch-at-the-next/ux.md@9a395aa854f375d01e4974d1f483fd9cfa11ef25
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F12-in-flight-plan-gates-switch-at-the-next/qa-plan.md@14f22501da6418741c50e3032eaadf4f42a73ef4

## Global constraints

- Work test first. Task 1 alone writes failing assertions for every automated QA scenario S1–S12 in the five named test files and any necessary CLI/MCP tests. Record which assertions are already green; do not weaken existing F2/F4 tests. Later tasks make the assertions pass. S13 is manual and has its own fixture task.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript, `.ts` relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env` (the OpenCode plugin exception does not apply). Tests use temporary Git repositories, controlled committer dates, an injected clock, an isolated store, and a fake reviewer; never call a real model CLI or cmux session. Migrations are append-only; this feature needs no migration.
- Preserve the approved PRD, architecture, UX, QA plan, and mockups. Use `npm run test:file -- <files>` for targeted tests, never bare `node --test`; run `npm run typecheck` after source changes. The controller dispatches QA on the cheapest cloud tier for one `npm run test:quiet` before the PR, obtains a CPU lease for heavy commands, reads the result, and reviews each diff with `git diff` and the reviewer role. `Tier: pool` means no tier override. Commits use the two AGENTS.md trailers.
- The invariant is stage-specific: a listed stage whose ready-form commit or earliest `gate_start` strictly predates its first opt-in stays with the person, including revised hashes. The next independently classified listed stage uses the critic. Equal timestamps are normal-path. Preserve existing escalation/human-path state and already Approved commits. A forged `source` cannot authorize a human verdict or approval. Classification and opt-in observation failures stop before critic dispatch, verdict mutation, or approval.
- Keep the source boundaries explicit. `checkDoc` gets historical sibling inputs from the candidate commit; no live working-tree fallback. Gated call sites explicitly invoke the exported post-validation config observer before using an uncommitted opt-in; unrelated config loads remain pure. The project identity comes from the realpath of `config.mainCheckout` and is shared across worktrees. A current stage removal disables this path even if historical evidence exists. No task changes files owned by another task in the same wave.

## Waves

Wave 1 is Task 1 alone. Wave 2 has independent, file-disjoint tasks for historical validation, audit projection, prompt prose, and the manual fixture. Wave 3 adds opt-in classification and the config observer on top of the historical helper. Wave 4 wires the classifier into gate, verdict, approval, CLI, and MCP boundaries. Wave 5 verifies the integrated feature and performs S13. A task within a wave never depends on a peer in that wave.

### Task 1. Write failing tests for all automated scenarios

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/feature/pre-opt-in.test.ts, test/feature/gate.test.ts, test/feature/approve.test.ts, test/feature/audit.test.ts, test/skills/critic-gate-prompts.test.ts, test/cli/feature.test.ts, test/mcp/feature.test.ts, test/feature/check.test.ts, test/config/load.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12

Add named `F12 S<n>` tests, using dynamic imports where a new module/export does not yet exist. S1–S3 and S7 cover earliest committed config listing, first uncommitted load persisted once across restart, strict/equal timestamps, ready-form Draft checks using the candidate commit's QA-plan and referenced siblings, gate-start-only evidence, and fail-closed Git/store errors. Add a focused `test/config/load.test.ts` unit test for the separately exported observer: idempotent append with injected store/clock, and `loadConfig` without a store remaining read-only. S4–S10 cover stable `pre_opt_in_ask` result and CLI/MCP labels, zero dispatch/rounds, person's separate rationale, revision binding and changes loop, forged-source rejection at both verdict and approval, next-stage critic dispatch, untouched Approved commits, and revision-keyed `gate_start` before reservation. S11 covers the separate flat pre-opt-in audit branch, both stored `source` and `path_reason` fields, and hash exclusion. S12 covers the shared prompt's exact stage-specific ask, verdict-before-approve sequence, revision wording, and absence of critic dispatch. Keep fixture clocks and commit times deterministic; verify no mutation after a classification failure. Run the named files with `npm run test:file -- <files>` and record the red results. Do not edit production files or prompts in this task.

### Task 2. Add historical snapshot and text-check helpers

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/history.ts, src/feature/check.ts
**Covers:** S1, S3, S7

Build an injectable Git history reader consistent with `history.ts`. Give its new exports distinct names from the existing `approvalCommit`, `changedSinceApproval`, and `taskCommits` exports; do not repurpose those approval helpers. Enumerate reachable commits for config/document in ancestry order, read committed bytes and committer timestamps, and distinguish missing history from absent evidence. Expose a text-based historical `checkDoc(parseDoc(path,text), context)` adapter that resolves roles, plan scenarios from the same commit's `qa-plan.md`, and referenced sibling existence from that commit. A candidate is ready only when valid and Draft; keep the earliest ready time. Reject unavailable objects and malformed snapshots with a typed cause for the classifier. Keep `checkPath` behavior for live callers. Run targeted pre-opt-in/check tests and typecheck.

### Task 3. Render the pre-opt-in audit

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/gate-doc.ts, src/feature/gate-audit-events.ts, src/feature/audit.ts
**Covers:** S11

Extend event normalization and readable projections with a separate rendering branch only when `human_verdict.source === 'pre-opt-in ask'`. Match `mockups/pre-opt-in-audit.txt` as flat lines: `Human verdict: <verdict> · source: pre-opt-in ask`, `Path reason`, `Person's reason`, `Revision hash`, `Ready at`, `Opted in at`, and `Critic rounds: none`. Store and display `source` and `path_reason` as separate fields; do not use the `gate-doc.ts` `path_classification ?? source` fallback to stand in for either. Leave the existing `### Human verdict` block intact for every other source, as well as other human-path and critic audits. The generated audit remains outside `revisionHash`; Status remains excluded. Run audit/gate tests and typecheck.

### Task 4. Add the shared controller action

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** plugin/skills/feature-start/critic-gate.md, plugin/skills/feature-start/stages/f3-hld.md, plugin/skills/feature-start/stages/f4-qa-plan.md, plugin/skills/feature-start/stages/f5-plan.md
**Covers:** S12, S13

Add `pre_opt_in_ask` to the shared action table: open the stage page, print its URL, explain that the existing ask stays with the person, ask the approved stage-specific approve/request-changes question, record their actual rationale with `feature gate-verdict`, then approve only after a matching verdict. On changes, resume the author, re-check, and repeat the human decision for the revised hash with the approved “critic was not dispatched” sentence. Do not dispatch reviewer/critic on this path. Handle `pre_opt_in_classification` by reporting the cause and retrying only after source recovery. Keep existing pinned fallback wording and six stage headings; edit stage files only if the shared action is not otherwise reachable. Run prompt, skills, and open-page tests.

### Task 5. Provide a repeatable S13 sign-off fixture

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** scripts/f12-signoff-setup.ts
**Covers:** S13

Commit an idempotent setup command: `node scripts/f12-signoff-setup.ts --reset`. It recreates only its own marked temporary fixture under the OS temp directory, refusing to delete an unmarked or symlinked path. Print the fixture checkout, stage document path, expected opt-in and ready times, revision hash, and reset command. Seed a valid Draft plan with same-commit QA plan, a controlled pre-opt-in ready commit, then a committed config opt-in; include the sibling HLD/QA plan as needed for the live stage check. Use an isolated main-checkout store, no credentials, no model CLI, and a reviewer stub that makes accidental dispatch observable. Re-running the command returns the same ready-before-opt-in state and discards prior verdict/audit edits. Use the checked-in F12 mockups as comparison frames; S13 uses the worktree's assigned `${MAESTRO_ORIGIN}` and the controller pane. Test the setup command itself twice and confirm its marker/reset guard. Do not edit the mockups or QA plan.

### Task 6. Classify opt-in and persist first-load evidence

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/feature/opt-in.ts, src/config/load.ts
**Covers:** S1, S2, S3, S7

Implement the architecture's shared classifier for HLD, QA-plan, and plan, recomputed on each gate/verdict/approval call. Find the first valid committed config listing from the resolved config source checkout and compare it with the project-scoped append-once `opt_in_load` event for uncommitted listing; use the earliest timestamp and preserve its millisecond `at` across retries/restarts. Derive the project key directly from `realpath(config.mainCheckout)` (`Config.mainCheckout` is declared in `src/config/schema.ts` and set by `loadConfig`); add no identity helper. Use that key with stage, `.maestro/config.yml` path, `opt-in-load:<stage>` unique key, version 1, config source/digest payload, and no revision hash. Export a separate post-validation observer function from `src/config/load.ts` that accepts the already validated config plus injected store/clock. Do not hook it inside `loadConfig` or `buildCtx` in `src/cli/context.ts`: unrelated commands must never append events. Task 7's gated callers invoke it explicitly before using uncommitted opt-in. Compare historical ready and earliest gate-start evidence strictly before opt-in, with config-current-list membership required. Return structured `pre_opt_in_classification` causes for Git, snapshot, config, or store failures; no silent critic fallback. Run pre-opt-in tests, the focused observer tests in `test/config/load.test.ts`, and typecheck.

### Task 7. Wire gate, verdict, approval, CLI, and MCP

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3, Task 4, Task 6
**Files:** src/feature/gate.ts, src/feature/approve.ts, src/feature/surface.ts, src/feature/gate-error.ts, src/cli/main.ts, src/mcp/tools.ts
**Covers:** S2, S4, S5, S6, S7, S8, S9, S10, S11, S12

After live shape/path validation and before critic reservation, classify the gate. For an old ask return stable `pre_opt_in_ask` with `entry_reason`, UTC ISO `ready_at`/`opted_in_at`, current F2 hash, no critic id, and zero new rounds. Preserve existing critic escalation/human-path state first. For a newly submitted normal gate, append revision-bound `gate_start` before reservation; duplicate hash keeps first time. Revisions of an old ask remain human-owned. Explicitly call Task 6's exported observer only at gated `stepFeatureGate`, `recordHumanVerdict`, and `featureApprove` entry points, using their already available validated config and store; do not add observer hooks to `loadConfig`, `buildCtx`, or unrelated CLI/MCP commands. Pass the same current classifier into `recordHumanVerdict` and the `preOptInClassification` approval seam; require the classified path, stored `source: 'pre-opt-in ask'`, separate stored `path_reason: 'pre-opt-in ask'`, and matching current hash, closing the forged-source bypass. Preserve the person's rationale and existing Approved commit. Map classification errors to `GateError` code `pre_opt_in_classification` before dispatch or mutation. Make CLI labels and next step match the approved gate/error mockups; preserve structured MCP fields and existing actions. Ensure each gated entry point observes uncommitted opt-in before use, including `featureApprove` after its config reload. Run all F12 automated test files, existing F2/F4 gate tests, and typecheck.

### Task 8. Verify integrated feature and S13

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5, Task 7
**Files:** none
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13

Run `npm run test:file -- test/feature/pre-opt-in.test.ts test/feature/gate.test.ts test/feature/approve.test.ts test/feature/audit.test.ts test/skills/critic-gate-prompts.test.ts test/cli/feature.test.ts test/mcp/feature.test.ts test/feature/check.test.ts test/config/load.test.ts` and `npm run typecheck`; record output. The controller dispatches QA for one leased `npm run test:quiet` before the PR. For S13, run `node scripts/f12-signoff-setup.ts --reset`, open the checked-in mockup page at the assigned origin, and drive the live controller pane through pre-opt-in approval and request-changes/revision asks. Compare the displayed choice and no-critic result with the approved frames; reset between paths. No account or external service is needed. Report manual observations and any mismatch; if a fix is required, return to its owning task rather than editing in this verification task.

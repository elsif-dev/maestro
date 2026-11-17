# Plan: Reviewer critic verdict shape

**Status:** Approved
**Feature:** F3 Reviewer critic verdict shape (#264)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F3-reviewer-critic-verdict-shape/architecture.md@73d66a0
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F3-reviewer-critic-verdict-shape/qa-plan.md@8bde173

## Global constraints

- Work test first. Task 1 alone adds failing tests for S1–S4; Task 2 makes them pass without weakening assertions. Preserve the approved PRD, architecture, and QA plan. F3 has no `ux.md`; it changes the reviewer prompt and its contract only. F2 owns the gate engine, verdict parser behavior, retry and round state, and audit. F4 owns feature-start prompts.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only, `.ts` suffixes on relative imports, no new dependencies or native modules, and no new environment reads outside the permitted directories. Do not change stored events, migrations, gate actions, or approval behavior.
- Keep the version 1 `Report.result` contract: complete JSON or the last fenced `json` block; required `findings`, `recommendation`, and nonempty `strongest_objection`, including on approval. A blocking finding needs one of the four supported reasons; a nit uses `blocking: false`. The ordinary diff-review verdict line remains in effect outside critic mode.
- Reuse `test/fixtures/gate-verdict.json`, the fake dispatch in `test/helpers/gate.ts`, and isolated temporary repositories. No services, accounts, seed data, flags beyond the existing fixture config, browser, or port are needed. Tests never launch a real model CLI or cmux/herdr session; deleting the temporary project resets state.
- Run targeted tests with `npm run test:file -- test/config/builtin-prompts.test.ts test/feature/gate.test.ts`, never bare `node --test`. After implementation, run `npm run typecheck` and one `npm run test:quiet`; the controller dispatches QA for the pre-PR full-suite gate. Obtain and release a Maestro CPU lease before any heavy command when the lease tools are available.
- `Tier: pool` means omit the tier override. Review the diff with `git diff` and the `reviewer` role before the controller commits. Commits use the AGENTS.md trailers; this planning run does not commit.

## Waves

Wave 1 contains Task 1 only. It extends F2's existing tests for the F3 prompt contract and the two incomplete verdict cases that F2 does not yet carry through a failed round. Wave 2 contains Task 2, which owns the shared reason vocabulary and reviewer prose and makes Task 1 green. Dependencies, not the wave number alone, control readiness.

### Task 1. Write failing reviewer contract and gate tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/config/builtin-prompts.test.ts, test/feature/gate.test.ts, test/helpers/gate.ts
**Covers:** S1, S2, S3, S4

In `test/config/builtin-prompts.test.ts`, load the built-in reviewer prompt and assert the critic section is conditional on the anchored F2 opener, requires the version 1 keys and a nonempty objection even for approval, names every exported `GATE_BLOCKING_REASONS` value, permits `blocking: false` nits, and forbids a trailing ordinary `verdict:` line in critic mode. Derive the expected opener from a real `stepFeatureGate` fake dispatch: create `gateRepo()`, take `calls[0].brief` after the first step, and compare its leading sentence to the prompt trigger. `brief()` is currently unexported; capture the dispatch argument through `test/helpers/gate.ts` rather than exporting a production helper solely for testing. Check that a normal diff brief does not match the trigger and that the existing diff-review instructions and final `verdict: approve|changes` line remain explicit.

In `test/feature/gate.test.ts`, extend the existing F2 S4/S5 cases rather than copy their approval, blocking, nit, or first-retry coverage. Replace the handwritten `blockingReasons` array in `test/helpers/gate.ts` with the exported `GATE_BLOCKING_REASONS` tuple, and use it for the fake-reviewer blocking matrix. For each `missing_objection` and `missing_findings` fixture, conclude the first fake critic and assert exactly one retry with no round; conclude that retry with the same incomplete shape and assert exactly one failed round, `round_count: 1`, and no approval. Keep the existing complete approval, all four blockers, nit, and unsupported-reason cases in the matrix. A missing export or prompt section is an expected red result at this stage; do not change production code or the fixture to make it green. Run the targeted test command and report the red assertions and any existing failures.

### Task 2. Share blocking reasons and instruct the reviewer critic

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/gate-verdict.ts, src/feature/gate.ts, agents/reviewer.md
**Covers:** S1, S2, S3, S4

Export a readonly `GATE_BLOCKING_REASONS` tuple from `src/feature/gate-verdict.ts`; derive the parser's allowed-reason set from it without changing parser acceptance. Import the tuple in `src/feature/gate.ts` and derive `brief()`'s reason text from it, keeping the existing opener, stage, path, hash, references, and version 1 schema. The static prompt cannot import TypeScript, so Task 1 tests compare its four literal names with the tuple.

Add a `Plan-gate critic` section to `agents/reviewer.md`. Match only a brief beginning `Review stage <hld|qa-plan|plan> at repository-relative path `, not a phrase quoted later in a diff. For that case, review the named stage document against its PRD and architecture and return one version 1 JSON object as the entire `Report.result`, or as the last fenced `json` block. Require `findings` even when empty, boolean `blocking` on each finding, one supported `reason` on blockers, an explicit `approve` or `changes_requested` recommendation consistent with blocking findings, and a substantive nonempty `strongest_objection` even on approval. Make clear that critic mode replaces the ordinary final `verdict:` line only for this gated brief. Preserve the existing ordinary code-review instructions and response line for other briefs. Agent prose belongs to `dev` in this task, not `tech-writer`.

Make Task 1 tests pass. Run `npm run test:file -- test/config/builtin-prompts.test.ts test/feature/gate.test.ts`, then `npm run typecheck` and the leased full suite `npm run test:quiet`; read the output and resolve concrete failures. Review the diff and report test results and any remaining contract risk to the controller.

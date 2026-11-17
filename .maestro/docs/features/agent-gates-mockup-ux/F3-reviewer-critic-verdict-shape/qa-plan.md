# QA Plan: Reviewer critic verdict shape
**Status:** Approved
**Feature:** F3 Reviewer critic verdict shape (#264)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | A listed plan-gate critic is selected only by the anchored opener emitted by the real F2 `brief()` output. Its prompt requires the version 1 findings, recommendation, and nonempty strongest objection contract; a finding is blocking only with one of the four `GATE_BLOCKING_REASONS`, an approval includes an objection, a nit uses `blocking: false`, and critic output has no trailing `verdict:` line. | F3 AC1 | automated | n | `test/config/builtin-prompts.test.ts` — reviewer critic contract follows the generated F2 brief opener and exported blocking reasons |
| S2 | An ordinary diff-review brief does not trigger critic mode; existing diff-review instructions and the final `verdict: approve|changes` line remain explicit. | F3 AC2 | automated | n | `test/config/builtin-prompts.test.ts` — ordinary reviewer instructions and verdict line remain available outside critic mode |
| S3 | Missing strongest objection and missing findings each make the critic response malformed; F2 launches exactly one retry, and a second malformed response records one failed round. | F3 AC3 | automated | n | `test/feature/gate.test.ts` — missing objection and missing findings retry once then fail one round |
| S4 | Fake reviewer verdicts exercise a complete approval, blocking findings for each exported reason, an unblocked nit, and malformed responses; only complete unblocked approval approves, while malformed responses follow the one-retry rule. | F3 AC4 | automated | n | `test/feature/gate.test.ts` — approval, exported blocking-reason matrix, nit, and malformed verdict cases |

## Risk areas

- The critic trigger can drift from F2's brief opener. Its contract test must derive the opener from an actual `brief()` result or dispatched fake run, not duplicate the expected sentence in a fixture.
- The blocking reason list exists in TypeScript and in static Markdown; prompt tests and fake iteration must compare/use `GATE_BLOCKING_REASONS` so vocabulary changes cannot silently diverge.
- Critic instructions must override the ordinary final verdict line only in critic mode. If the instruction is ambiguous, the reviewer may return a response that F2 retries as malformed.
- Prompt tests and fake verdict tests prove the contract and parser behavior, not that a live model returns a substantive objection or identifies every defect.
- F2 already covers much of the fake verdict and retry behavior. Extend those focused cases only for gaps, especially that missing findings and missing objection each fail after their single retry.

### Seed data and fixtures

No external seed data. Use `test/fixtures/gate-verdict.json` for approval, all blocking reasons, nit, missing findings, missing objection, and malformed responses. `test/helpers/gate.ts` and `gateRepo()` provide an isolated temporary project and fake reviewer runs; derive the reason iteration from exported `GATE_BLOCKING_REASONS` rather than adding another reason list.

### Accounts

None. Tests use local fixtures and fake runtimes.

### Flags and config

The fake gate project opts in with `workflow.auto_approve: [plan]`. No external feature flags or environment configuration are required.

### Services

No services, browser, or ports are required.

### Stubs and reset

Use the fake dispatch and run reports in `test/helpers/gate.ts`; never invoke a real model CLI or cmux/herdr session. Each `gateRepo()` creates a temporary git repository and isolated store. Test teardown removes temporary state; no shared database reset is needed.

### Setup command

`npm run test:file -- test/config/builtin-prompts.test.ts test/feature/gate.test.ts`

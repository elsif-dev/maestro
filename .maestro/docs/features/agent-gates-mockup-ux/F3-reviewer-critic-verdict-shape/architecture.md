# Reviewer critic verdict shape
**Status:** Approved
**Feature:** F3 Reviewer critic verdict shape (#264)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b
**User-visible:** no — this slice changes the reviewer agent prompt and automated contract tests only; it adds no human-facing command, page, or approval path.

The named F3 section of the approved PRD sets four outcomes: a complete structured critic response for listed plan gates, unchanged ordinary diff review, F2's malformed-response retry, and fake responses for each verdict case. F2 is merged at `4c7f3a8`. F3 has no own `ux.md`; the upstream F2 `ux.md` describes the gate actions and audit that consume these verdicts. No sign-off seed data, account, flag, service, stub, or reset procedure is needed for a human surface. QA can reach every F3 case in a temporary project with the existing fake reviewer in `test/helpers/gate.ts`, the JSON fixture, and F2's gate tests; deleting that temporary project resets it.

Verified project facts in this worktree:

- `agents/agents.yml` selects `agents/reviewer.md`; `src/config/builtin.ts` loads it into the reviewer role, and dispatch passes that prompt with the F2 brief. There is no second built-in reviewer prompt.
- `src/feature/gate.ts` creates a brief beginning `Review stage ${stage} at repository-relative path ${path}.` for `hld`, `qa-plan`, and `plan`. It asks for version 1 JSON in `Report.result` and names all four blocking reasons.
- `parseGateVerdict` in `src/feature/gate-verdict.ts` accepts a JSON object occupying the entire result or the last fenced block explicitly labeled `json`. It requires version 1, an array of findings, a nonempty `strongest_objection`, a valid recommendation, and an allowed reason on each blocking finding. It rejects a recommendation that contradicts the blocking flags. A nonblocking finding may omit `reason`.
- `src/feature/gate.ts` retries a malformed or incomplete concluded critic response once before storing one failed round. The fixture already contains approval, all four blocking reasons, a nit, missing fields, and invalid reasons. The existing F2 tests exercise many of these cases.

Architectural assumption: the F2 gate brief's opener is a stable protocol marker for reviewer prompt selection. F3 will lock that marker to the prompt with a drift test. If a later gate changes the opener, that test must force a deliberate joint update.

## Decisions

### Select critic behavior from the F2 brief opener

Add a `Plan-gate critic` section to `agents/reviewer.md`. It applies only when the incoming brief opens with `Review stage <hld|qa-plan|plan> at repository-relative path ` followed by a path. Match the opener at the start of the brief, not an incidental quote later in a diff. The reviewer then reads the named stage document, its PRD, and the architecture named in the brief and evaluates that stage's requirements and testability. Keep the existing ordinary diff-review instructions and final verdict line for every other brief. The critic section explicitly overrides only the ordinary review response format, including the current `verdict: approve|changes` final line.

The gate engine already restricts stage and document path before constructing this brief; the prompt trigger is routing for the agent, not an authorization or validation boundary. A drift test should construct or inspect a real dispatched F2 brief and prove its opener matches the documented trigger. It should also assert that the ordinary reviewer instructions remain in the prompt.

Rejected: a separate reviewer role or a duplicate prompt file. The existing dispatch path already selects `reviewer`, and a second prompt would add configuration and drift points without changing gate placement.

### Emit exactly the version 1 verdict contract

In critic mode, request a single JSON object with `version: 1`, `findings: []`, `recommendation: "approve" | "changes_requested"`, and a nonempty `strongest_objection`, including on approval. Each finding has `text` and boolean `blocking`. A blocking finding also has `reason`, exactly one of `correctness`, `missing_requirement`, `untestable_plan`, or `prd_hld_contradiction`; a nit has `blocking: false` and need not have a reason. An approval has no blocking findings. A changes-requested recommendation has at least one blocking finding. Preserve `findings: []` when there are no findings. Ask for a substantive strongest objection even when approving, so a complete approval still records the critic's principal residual concern.

The output must be either the entire `Report.result` as JSON or the last fenced block labeled `json` in that result. If the agent adds explanatory prose, the JSON block must be last. It must not append the ordinary `verdict: approve|changes` line in critic mode. This makes the prompt unambiguous even though F2's parser technically accepts trailing prose after a JSON fence. `Report.result` is a string, so the fake run may serialize the object with `JSON.stringify`; no new report transport is required.

Rejected: free-form prose with a final approve line. F2 does not use that line as gate evidence and would retry it as malformed. Also rejected: making every finding blocking; a nit must be recordable without preventing approval.

### Keep the blocking vocabulary in one TypeScript source

Export a readonly `GATE_BLOCKING_REASONS` tuple (and derived reason type if useful) from `src/feature/gate-verdict.ts`. Build the parser's allowed-reason set and the reason list in `gate.ts`'s `brief()` from that same tuple. `agents/reviewer.md` is static text, so test its four literal reason names against the exported tuple. Derive any test-helper reason iteration from the export rather than maintaining another handwritten array. This changes no parser acceptance rule or stored event shape.

The drift test in `test/config/builtin-prompts.test.ts` should check all four reasons, the gate brief opener, the version and required keys, `strongest_objection` on approval, `blocking: false` for a nit, and the preserved ordinary diff-review instructions. A focused parser/gate test should prove the fixture and fake reviewer can supply a complete approval, each blocking reason, a nit, and both missing-objection and missing-findings responses. For each malformed response, assert that the first failure launches exactly one retry and the second failure stores one failed round. Existing F2 coverage may be extended rather than duplicated; add only cases it lacks.

Rejected: copying the four strings into `gate.ts` and test helpers. Those copies can diverge while individual tests still pass.

## Reuse

- Reuse the built-in reviewer loading path (`agents/agents.yml` → `src/config/builtin.ts` → dispatch) and the current reviewer role. No new role, runtime, dependency, or environment access is needed.
- Reuse F2's `parseGateVerdict`, `stepFeatureGate`, retry state, and durable round record. F3 does not change gate actions, approval enforcement, audit rendering, or storage.
- Reuse `test/fixtures/gate-verdict.json`, `test/helpers/gate.ts`, and `test/feature/gate.test.ts` as the fake reviewer and acceptance harness. Their existing fixture cases cover the requested shapes; fill a fixture gap only if a targeted assertion reveals one.
- Reuse `test/config/builtin-prompts.test.ts` for static prompt contract checks.

## Interfaces

The critic input is the F2 reviewer brief. Its leading sentence has stage and repository-relative document path; the following text carries revision hash and PRD/architecture references. The reviewer prompt uses the leading sentence to select critic mode. F2's dispatch and run report remain the transport boundary: the reviewer returns one string in `Report.result`, and `parseGateVerdict` produces a complete verdict or an incomplete reason.

The version 1 response shape is:

```json
{"version":1,"findings":[{"text":"A required case is absent.","blocking":true,"reason":"missing_requirement"}],"recommendation":"changes_requested","strongest_objection":"The absent case leaves the gate untestable."}
```

For approval, `findings` may be empty, `recommendation` is `approve`, and `strongest_objection` remains a nonempty string. For a nit, `blocking` is `false` and the recommendation may still be `approve`. F2 decides whether the JSON is complete and whether a round blocks; the prompt cannot certify its own output. No migration or external interface version change is needed.

Invariants: critic mode is selected only by the anchored F2 opener; ordinary review keeps its existing report contract; every critic verdict has `findings` and a nonempty objection; a blocker has one allowed reason; an approval has no blocker; and malformed data cannot become approval evidence. The static prompt and code vocabulary must agree.

## Data flow

1. F2 validates a listed stage document and dispatches `reviewer` with the gate brief. The loaded built-in prompt includes the conditional critic section.
2. The reviewer sees the leading `Review stage ... at repository-relative path ...` sentence, reads the named artifacts, and returns the version 1 verdict in `Report.result` using one of F2's accepted JSON placements.
3. F2 parses the result. A complete, unblocked response becomes an approving round; a complete blocking response becomes a revise round. A malformed response gets F2's one retry, then one failed round if the retry also fails.
4. Tests drive the fake reviewer through the same gate entry point and check both prompt/code agreement and the resulting actions. F4 later invokes this F2 path from feature-start prompts; F3 adds no controller action.

## Failure handling

- Missing findings, empty or missing objection, invalid JSON, unsupported reason on a blocking finding, invalid finding flag, or contradictory recommendation is incomplete under the existing F2 parser. F2 retries once and records one failed round if the second attempt is also incomplete. No fallback to the ordinary verdict line.
- A nonblocking nit does not trigger a retry and does not block approval. A malformed blocker is not silently downgraded to a nit.
- If the brief opener or reason vocabulary changes, drift tests fail and require an explicit coordinated change to the prompt, brief, parser, and fixtures. A prompt mismatch at runtime remains subject to F2's parser and retry; it cannot authorize approval by itself.
- Existing F2 behavior handles timeout, runtime failure, changed document revision, and restart recovery. F3 adds no separate persistence or failure path.

## Risks

- **Prompt compliance:** static instructions cannot guarantee that a model returns valid JSON or a meaningful objection. The strict parser and one retry remain the enforcement boundary. Tests prove the contract and fake behavior, not the quality of live model reasoning.
- **Trigger drift:** matching a literal brief opener is simple but ties two text artifacts together. The drift test must use the actual `brief()` output or a dispatched fake run, not two copied strings in the test.
- **Review-mode ambiguity:** the ordinary prompt currently requires a final `verdict:` line. The conditional section must explicitly replace that instruction for critic mode, while preserving it for diff reviews. A test should assert both clauses remain explicit.
- **Test duplication:** F2 already covers several fixture cases and retries. Extend existing tests only for missing evidence, especially second malformed attempt behavior; avoid parallel harnesses that validate different paths.

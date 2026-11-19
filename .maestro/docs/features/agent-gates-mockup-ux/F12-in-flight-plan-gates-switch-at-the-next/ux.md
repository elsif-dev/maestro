# In-flight plan gates switch at the next gate
**Status:** Approved
**Feature:** F12 In-flight plan gates switch at the next gate (#273)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@9f18d2e328527ea17c1751cefbc33a4ebceade67

## Flows

### An already-open gate stays with its person

After `workflow.auto_approve` begins listing the stage, `feature gate` classifies the existing ready document against the opt-in moment. If it was ready before opt-in, the result is `pre_opt_in_ask`: show the document and explain that its ask predates opt-in. Ask the person to approve or request changes. Record the decision with `feature gate-verdict`; run `feature approve` only for an approval matching the current revision hash. This path launches no critic.

For requested changes, send the feedback to the author. Once revised and checked, return the new revision to the same person. The new hash invalidates the prior decision; do not run a critic. (PRD F12; architecture “Route the old ask before reserving a critic”.)

### The next listed gate uses the critic

Classify each stage independently. Once the pre-opt-in ask is resolved, a later listed gate with no pre-opt-in evidence follows F2/F4: launch the critic, wait for its run, and follow the returned action. (PRD F12, F2, F4.)

### Recovery and unchanged approvals

If classification cannot read git history or the store, stop before dispatch and report a structured error; retry after the source is available. A direct human verdict on a normal critic gate is ineligible. A hash mismatch requires the person to review the current revision. An already-Approved document remains Approved and is not rewritten when the setting changes. The audit shows the human-path source and decision. (PRD F12; architecture “Failure handling”.)

## Screens and states

All terminal text and hashes are illustrative. New F12 fields are shown with the established action discriminator and CLI labels; exact error serialization and non-gate approval summaries remain implementation-defined.

| Screen/state | Contents and controls | Mockup |
| --- | --- | --- |
| Open-before-opt-in gate, MCP JSON and CLI | `pre_opt_in_ask`, source, ready and opt-in timestamps, current revision hash; no critic id. | `mockups/pre-opt-in-gate.txt` |
| Controller ask, verdict and approval | Open the plan; explain the ask predates opt-in; approve/request changes. Matching approval is recorded and committed with the pre-opt-in source. | `mockups/pre-opt-in-approval.txt` |
| Request changes and revised document | Author receives feedback; changed hash returns to same person; no critic dispatch. | `mockups/request-changes-loop.txt` |
| Next listed gate | Normal F2/F4 critic wait and approval route for the next independently classified stage. | `mockups/next-gate-critic.txt` |
| Ineligible verdict, classification failure, stale hash | Explicit error and safe recovery; classification failure launches no critic. | `mockups/errors.txt` |
| Already Approved document | Existing approval and commit remain unchanged. | `mockups/already-approved.txt` |
| Stage/status audit | Readable audit identifies the human verdict source, decision, reason, and matching hash. | `mockups/pre-opt-in-audit.txt` |

## Accessibility

- Use plain text labels for every action, error, source, and next step. No meaning depends on color.
- Keep terminal frames selectable and copyable; wrap long paths and hashes. Include full JSON keys and complete human-readable explanations.
- Distinguish action and error states with words so screen-reader users and plain-text readers get the same information. The controller asks one explicit question with “Approve” and “Request changes” options.
- Show no critic run identifier on the pre-opt-in path, because no critic is dispatched. State this in text as well as by omission.

## Assumptions

- Timestamps, hashes, commit ids, and example prose are illustrative. `entry_reason`, `ready_at`, `opted_in_at`, and `revision_hash` are architecture-defined new result fields; exact timestamp formatting and full JSON envelope are not frozen in the PRD.
- The requested human verdict reason is the person's rationale, while the stored path/source is `pre-opt-in ask`.
- The controller uses the existing stage page-opening mechanism and `AskUserQuestion`; no new navigation surface is introduced.

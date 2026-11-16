# Verdict record and round engine
**Status:** Approved
**Feature:** F2 Verdict record and round engine (#263)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Flows

### Start and resolve a listed gate

The controller calls `maestro feature gate DOC --author-run RUN_ID` for a listed `hld`, `qa-plan`, or `plan`. The required author run identifies the revision's author and provides runtime evidence. The engine validates the stage document and revision hash before reserving a critic attempt. MCP callers use `feature_gate` and receive the same discriminated action shape. On later calls, the reservation supplies the author run id, so it can be omitted.

`wait` identifies the one critic run to wait for. A pending critic remains `wait` with that same id. A complete report is ingested into a round. An unblocked report returns `approved`; the controller then calls `maestro feature approve DOC`. A blocked report returns `revise` and findings with reasons; after the author revises, the next gate call records the old-to-new hash transition and starts a new round. There are at most three rounds. A third blocked/failed round returns `escalate`, with author and critic positions, open blocking findings, and strongest objection for the person to review.

An attempt that fails, times out, stops, lacks runtime evidence, or has a malformed verdict gets one retry. A second failed attempt creates one failed round, so retries do not inflate the round count. The engine stores progress before showing the next state, making repeated calls recoverable.

### Human decision and approval

After escalation, the controller presents the summary and records the person's explicit decision with `maestro feature gate-verdict DOC --verdict approve|changes-requested --reason TEXT`. A changes-requested verdict keeps the gate on the human path across revisions; each changed revision returns to the person rather than launching another critic. A matching human approval allows `feature approve`. A fresh critic-path gate refuses a human verdict. The reason is required for a change request.

Before stamping and committing a listed stage, `feature approve` verifies a complete approval against the current revision hash. A stale or absent verdict refuses without changing the document. Unlisted stages retain the existing check, stamp, and commit path. The audit is a readable projection of stored events and is not itself approval evidence. (PRD F2.)

### Audit and recovery

The stage document contains one marked audit block. The rendered Markdown is for readers; source view shows the exact markers and generated text. The block includes rounds and attempts, revision hashes, findings and blocking reasons, strongest objections, same-runtime wording, author revisions, escalation, and human verdicts. If the process stops after storing an event but before updating the block, the next gate call rebuilds it. The hash excludes this block and the single `**Status:**` line, so stamping and audit refreshes do not stale a verdict. (Architecture: hash and renderer decisions.)

## Screens and states

All examples use a hypothetical listed plan stage. Terminal output is plain text with explicit labels; MCP examples show the returned action object. Errors are designed to identify the next safe action without suggesting that the stage was approved.

| Screen/state | Contents and controls | Mockup |
| --- | --- | --- |
| First gate call / wait | Command, revision hash, round count, reviewer run id, and next action. MCP shape includes exactly one `critic_run_id`. Controller action is to wait for that run and call gate again. | `mockups/gate-wait.html` |
| Critic approval / feature approve | Complete round with no effective blockers and strongest objection; `approved` includes matching hash. Show separate `feature approve` command and successful stamp/commit. | `mockups/gate-approved.html` |
| Blocking finding / revise | Findings retain text and explicit blocking reason; `revise` does not imply success. The next action is to revise the stage doc, then call gate again. | `mockups/gate-revise.html` |
| Three-round escalation | Three rounds and any retries; escalation summary identifies author and critic positions, open blockers, strongest objection. Human verdict command follows only after the person decides. | `mockups/gate-escalate.html` |
| Same-runtime critic | Shows same-runtime status as text in terminal, MCP response, and audit. Same-runtime review still counts; it is not conveyed by color alone. | `mockups/gate-same-runtime.html` |
| Human change-request path | Human verdict and reason, subsequent revision hash, and no further critic launch. Revised text returns to a human decision. | `mockups/gate-human-path.html` |
| Error / refusal states | Separate labeled examples for unlisted stage, malformed/stale audit markers, missing Status, missing author run id, busy store, fresh-path human verdict refusal, stale human verdict, missing/stale approval evidence, and hand edit after verdict. | `mockups/gate-errors.html` |
| Audit block, rendered | Readable generated block with all the fields readers need to understand the history. | `mockups/audit-rendered.html` |
| Audit block, source | Exact start/end markers and Markdown source; illustrates safe embedding inside the stage document. | `mockups/audit-source.html` |

The waiting states have a recovery path: rerun the gate after `wait`; it returns the reserved run or ingests the concluded report idempotently. Failed attempt and retry states are shown in the error/recovery mockup. Successful approval always names the hash that matched. No visual status relies on color.

## Accessibility

- Terminal and source examples use readable monospace text, a clear prompt/output distinction, sufficient contrast in both light and dark themes, and no color-only status cues. CSS supports `prefers-color-scheme`.
- Labels such as `ACTION`, `ERROR`, `REVISION HASH`, and `NEXT` make status understandable when color is unavailable or copied as plain text. Findings and reasons are written in full.
- Preserve ordinary text selection, copy/paste, and wrapping for long paths and hashes; examples do not rely on horizontal scrolling to discover the action or explanation.
- JSON keys are named and nested according to the action; the human-readable CLI form puts the action and next step before long evidence details.
- Mockups are static representations of CLI/MCP and document output, not interactive controls. The actual command names are presented as selectable text.

## Assumptions

- Example identifiers, hashes, paths, finding text, timestamps, and commit IDs are illustrative. The architecture specifies action fields but does not freeze a full serialized JSON envelope; mockups use the established `action` discriminator and readable field names to make that shape evaluable.
- Error wording is illustrative; the interface should retain the error category and relevant document path/hash even if implementation wording differs.
- For a document edited during a critic run, the recorded round remains attached to the dispatched hash and cannot approve the newer revision. The exact CLI label for resubmitting that current revision remains implementation-defined.
- A failed pair of critic attempts consumes one of the three stored rounds and leads to escalation if no approval is reached, as stated by the architecture.

# Green merge against expected trees
**Status:** Approved
**Feature:** F5 Green merge against expected trees (#244)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4

## Flows

### Follow a green batch
The controller waits on a member PR. Each terminal or pending `merge_queue_wait` result identifies the entry and state; a merged result includes that member's `merge_sha`. Operator status retains the existing driver line and FIFO PR rows, with each row identifying its batch and merge SHA as it completes. After the last member, all rows are terminal and the last expected tree is the QA-tested tree. See PRD F5 and F9.

### Recover after main moves or a member gate refuses
Status keeps already merged members and shows survivors being restacked and retested. An external tree move bounces nobody. An own-gate refusal identifies only the refused PR as bounced; the remaining members return to the restack/retest path. The controller continues waiting on each survivor's durable entry. See PRD F5.

### Stop on a landed tree mismatch
The landed PR remains `merged` with its `merge_sha`; later members are `failed` with expected and actual tree ids. `merge_queue_status` exposes a persisted incident with batch id and both tree ids, and explicitly says the drain stopped. The operator next step is to inspect the incident and reconcile `main` before manually deciding how to proceed; no automatic restack or retry is implied. The controller receives the landed member's merged result and failed results for affected members. See PRD F5 and F9.

### Hand non-green QA to bisect
For `real_red` or `inconclusive`, no member is merged by this path. The controller is told the batch was handed to F6 bisect; the queue status rows remain non-merged until the bisect path records outcomes. See PRD F5 and F6.

## Screens and states

All examples use selectable plain text and JSON, with illustrative identifiers. Proposed `batch_id`, `expected_tree`, `actual_tree`, `incident`, `drain`, and `next_step` fields are F5 additions, not current source output. The CLI text retains the current `driver:` and `#<pr> <state>` style; the JSON follows the current status envelope (`entries`, `queue`, `lock`, `driver`).

| Screen/state | Contents | Mockup |
| --- | --- | --- |
| Green batch merging, k of n | FIFO rows show merged SHAs and remaining member state; wait returns merged for a completed member. | `mockups/green-progress.txt` |
| Batch fully merged | All entries are merged with per-member SHAs; wait reports the selected member SHA. | `mockups/batch-merged.txt` |
| External main move | No member is bounced; survivors are restacking and awaiting new QA. | `mockups/external-main-move.txt` |
| One member gate refusal | Only the refused PR is bounced with gate reason; survivors restack and retest. | `mockups/member-bounced.txt` |
| Post-merge tree mismatch | Persisted incident identifies batch, landed PR and SHA, expected/actual trees, failed survivors, stopped drain, and operator next step. | `mockups/tree-mismatch.txt` |
| Real red or inconclusive QA | No merge; outcome is handed to bisect. | `mockups/non-green-bisect.txt` |

## Accessibility

- Plain text is the primary representation; outcome is spelled out in words and is never conveyed by color alone.
- Keep PR rows in FIFO order and use explicit labels for batch id, expected tree, actual tree, merge SHA, and next step. Do not truncate identifiers needed to distinguish an incident.
- JSON uses stable keys and explicit values (`state`, `batch_id`, `merge_sha`, `expected_tree`, `actual_tree`, `next_step`); arrays retain FIFO order. Missing incident data is omitted, not encoded as a color or ambiguous empty string.
- Terminal output remains readable when copied or read by a screen reader. Prefix messages such as `TREE MISMATCH` and `DRAIN STOPPED` make the exceptional state understandable without visual emphasis.
- Examples are static output frames; there are no interactive controls in these surfaces.

## Assumptions

- Tree ids and commit SHAs below are illustrative. Full ids are used so mismatch evidence can be copied accurately.
- While restacking/retesting, status uses existing in-progress queue states where available and adds a readable batch activity detail; exact persistence/render contract is proposed by architecture and remains to be implemented.
- On tree mismatch, operator next step is inspection and reconciliation of `main`; UX does not prescribe a merge, retry, or restack policy.

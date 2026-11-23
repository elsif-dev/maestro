# Bisect only a real red
**Status:** Approved
**Feature:** F6 Bisect only a real red (#245)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4

## Flows

### Watch a red batch bisect
The driver takes over from F5's non-green handoff and runs the isolation procedure itself. While a subset is open, `merge_queue_status` shows `driver: running (bisect)` and a `batch_activity` of `bisect PRs #<pr> … on <base tree>` that names the open subset and the full base tree it is being tested against. Members stay non-terminal (`testing`) until `resolve` writes each terminal state, so a red batch that used to sit on one static "handed to F6 bisect" line now shows which PRs are still in play. A controller's pending `merge_queue_wait` carries the same `batch_activity`, so it can see the open subset without polling status. See PRD F6 steps 1–5 and F9.

### Reach a terminal outcome
`resolve` ends each member `merged`, `bounced`, or `failed`, and the reasons carry the isolation evidence (PRD F6 steps 3–5):

- every non-empty stack `real_red`: each PR `bounced` with its own F1 `realRedReason` (`real_red: <n> failure(s): <names>`); the controller's `merge_queue_wait` returns `bounced` with that reason and `next_step`.
- both halves green and the confirming qa `real_red`: every PR `failed` with `red did not isolate; base=<base>; tested_tree=<tree>`; nobody is bounced.
- both halves green and the confirming qa green: the original stack merges as one, each row `merged` with its `merge_sha`, and the bisect line is gone. The halves are not merged on their own.
- a second inconclusive (including a vanished retry) on the earlier half: those PRs `failed` with the F1 infra token (`timeout`); the later half merges from the green class it already took because the base did not change.
- a leaf `real_red` only on a later base and green alone on the original base: that PR `failed` with `combination: real_red on <later base>; green on original base <original base>` and is not bounced. A leaf red on the original base, and a one-PR batch, bounce as F1 does.

### Stop on a mismatch or an operator abort
A post-merge tree mismatch while merging a half returns `stop`: the landed member stays `merged`, the remaining members (including a later half that was classified but never merged) are `failed` with F5's expected and actual trees, and F5's incident block, `DRAIN STOPPED`, and `NEXT STEP` are shown unchanged. `resolve` starts no sibling and merges no later half. An operator abort (`queueStop`) also returns `stop`: status shows the drain stopped, the open subset still named, and every unmarked member unchanged, so no later batch is claimed. See PRD F6 and F8.

## Screens and states

All examples are selectable plain text and JSON with illustrative ids and full-length tree ids and SHAs. F6 adds no status key and no wait terminal state: `batch_activity` and `driver.reason` are F5's, and the pending `eta_s` is F9's. The CLI keeps the `driver:` line and the `#<pr> <state>` row style; the JSON keeps the `entries`, `queue`, `lock`, `driver`, `incident` envelope.

| Screen/state | Contents | Mockup |
| --- | --- | --- |
| Bisect in progress | `driver: running (bisect)`; every row `testing` with `batch_activity` naming the open subset and full base tree. | `mockups/bisect-in-progress.txt` |
| Red isolated | All four `bounced`, each with its own F1 `realRedReason`; wait returns `bounced` with the reason. | `mockups/red-isolated.txt` |
| Red did not isolate | Both halves green and confirming qa `real_red`; all four `failed` with `red did not isolate; base=…; tested_tree=…`; none bounced. | `mockups/red-did-not-isolate.txt` |
| Confirming green | Confirming green merges the four as one stack; all four `merged` with merge SHAs and the bisect line gone. | `mockups/confirming-green.txt` |
| Infra fail on earlier half | Two inconclusive retries `failed` the earlier half with the `timeout` token; the later half `merged` from its green class. | `mockups/infra-fail-earlier-half.txt` |
| Combination, not bounced | A leaf red on a later base but green alone on the original base `failed` with the `combination:` reason; siblings keep their merged states. | `mockups/combination-not-bounced.txt` |
| Tree mismatch during a half merge | `driver: stopped (tree mismatch)`; the landed member stays `merged`, later members `failed`, F5's incident and `DRAIN STOPPED`/`NEXT STEP` shown. | `mockups/tree-mismatch-during-half.txt` |
| Operator abort | `driver: stopped (aborted)`; the open subset still named and every unmarked member unchanged, so no later batch is claimed. | `mockups/operator-abort.txt` |
| One-PR batch red | A one-entry batch `real_red` bounces with the F1 solo reason; same shape as F1 solo. | `mockups/one-pr-real-red.txt` |

## Accessibility

- Plain text is the primary representation; each outcome is spelled out in words (`bounced`, `failed`, `merged`, `stopped (bisect)`, `stopped (aborted)`) and is never conveyed by color alone.
- Full identifiers are shown, not truncated: PR numbers, batch id, base tree, tested tree, expected/actual trees, and merge SHAs stay complete so isolation evidence can be copied.
- Terminal rows keep FIFO order, and the JSON keeps stable keys (`state`, `reason`, `batch_id`, `batch_activity`, `merge_sha`, `expected_tree`, `actual_tree`); arrays stay FIFO. Missing incident data stays omitted rather than encoded as an empty string.
- The bisect activity is a batch-level projection, so it appears on every member row of the open batch; the wording `bisect PRs #<pr> … on <tree>` names the open subset in words, not by highlighting.
- These are static output frames; there are no interactive controls in these surfaces.

## Assumptions

- Ids, tree ids, and SHAs are illustrative. Base and tree ids are full length so mismatch and isolation evidence can be copied accurately.
- The pending `merge_queue_wait` carries F9's `eta_s` (1080 here) beside `batch_id` and `batch_activity`; F6 adds no new wait key.
- `batch_activity` for an F6 cursor is rendered for the whole open batch, so all member rows show the same `bisect PRs …` line while the subset is open.
- The operator-abort frame shows `driver: stopped (aborted)`, reusing F5's existing `stopped` driver state and F6's `aborted` stop reason. The architecture's `queueStop` currently only disarms the lock, so surfacing `aborted_at` in status (instead of the fallback "no driver" health) is the proposed detail this frame depends on.
- `driver.reason` carries `bisect` (not a `phase` field) while the bisect activity is showing.
